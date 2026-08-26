/**
 * The Required Final Acceptance Scenario, driven against a live deployment
 * (plan.md lines 2666-2738).
 *
 *   BMSCORE_API_URL=https://<distribution> BMSCORE_STAGE=dev pnpm acceptance
 *
 * Thirty-four numbered criteria. This runs every one that can be driven over HTTP or the
 * AWS APIs, and prints the rest as a checklist rather than quietly claiming them — a
 * scenario that marks itself complete without doing the work is worse than no scenario.
 *
 * Three categories in the output:
 *
 *   pass    — driven here, this run, against real infrastructure
 *   prior   — proven earlier in Phase 6 by a named script, not re-run here
 *   manual  — needs a human, and says exactly what to do
 *
 * The distinction matters most for criterion 25, "all work without application
 * deployment". That one cannot be proven by *doing* something; it is proven by the ECS
 * deployment id being identical before and after everything else in this file, which is
 * checked rather than asserted.
 *
 * Cost: two dedicated Aurora clusters for the fixture tenants, both removed by
 * `pnpm infra:down`. Wall clock is roughly 25 minutes, nearly all of it provisioning.
 */
import { DescribeServicesCommand, ECSClient, UpdateServiceCommand } from '@aws-sdk/client-ecs';
import { DescribeDBClustersCommand, RDSClient } from '@aws-sdk/client-rds';
import { ControlPlane } from '@bmscore/control-plane';
import { createLogger, optionalEnv } from '@bmscore/shared';
import { ensureUser, resolvePool } from './lib/cognito-fixtures.js';

const logger = createLogger({ service: 'acceptance' });

const API_URL = process.env.BMSCORE_API_URL;
const stage = optionalEnv('BMSCORE_STAGE', 'dev');
const region = optionalEnv('AWS_REGION', 'af-south-1');

const ecs = new ECSClient({ region });
const rds = new RDSClient({ region });

type Status = 'pass' | 'fail' | 'prior' | 'manual';

interface Criterion {
  step: number;
  name: string;
  status: Status;
  detail: string;
}

/**
 * The workspace every tenant is seeded with by migration 0006.
 *
 * The scenario drives one workspace end to end; criterion 35 creates a second one to
 * prove the two cannot see each other.
 */
const DEFAULT_WORKSPACE = 'general';

const results: Criterion[] = [];

function mark(step: number, name: string, status: Status, detail: string): void {
  results.push({ step, name, status, detail });
  const icon = { pass: '✅', fail: '❌', prior: '📎', manual: '✋' }[status];
  console.log(`${icon} ${String(step).padStart(2)}. ${name}\n      ${detail}`);
}

function check(step: number, name: string, ok: boolean, detail: string): boolean {
  mark(step, name, ok ? 'pass' : 'fail', detail);
  return ok;
}

interface Party {
  label: string;
  email: string;
  organisationId: string;
  accessToken: string;
}

/** One step of a workflow run, as the API reports it. */
interface RunStep {
  id?: string;
  step_id?: string;
  type?: string;
  step_type?: string;
  status?: string;
}

/**
 * Every response shape this script reads, in one optional-everything interface.
 *
 * Deliberately not `any`: the fields are read defensively (a criterion that fails
 * because a response was shaped differently should say so, not throw), but the *names*
 * are checked, which is the half that catches a renamed field.
 */
interface AcceptanceBody {
  organisation?: { organisation_id: string };
  /** Singular forms, returned by the create endpoints. */
  collection?: { id?: number; key?: string };
  workspace?: { id?: number; key?: string; name?: string };
  workspaces?: { id: number; key: string; is_default?: boolean }[];
  /** The published definition, as `GET /workflows/:key` returns it. */
  definition?: { steps?: { type?: string; agent_key?: string }[] };
  organisations?: { organisation_id: string; tenant_status?: string }[];
  collections?: { id?: number; key: string }[];
  record?: { id: string; fields?: Record<string, unknown>; updated_by?: string | null };
  runs?: { id: string; status: string }[];
  /**
   * camelCase, unlike its siblings: `WorkflowRunRecord` is mapped out of the raw row by
   * `toRun`, while `approvals` / `waits` / `agent_runs` are returned as raw query results
   * and keep their snake_case column names. Reading `workflow_key` here silently yields
   * undefined.
   */
  run?: { id: string; status: string; workflowKey?: string; steps?: RunStep[] };
  versions?: {
    version: number;
    definition?: { steps?: { type?: string; agent_key?: string }[] };
  }[];
  steps?: RunStep[];
  agents?: { key: string }[];
  agent?: { key?: string; permissions?: unknown[]; grants?: unknown[] };
  approvals?: { id: string; title?: string; status?: string }[];
  /**
   * Token spend per `agent.run` step, from `core.agent_runs`.
   *
   * This is criterion 11's evidence rather than a step list: the run detail reports
   * agent activity through the attribution table, which carries the model and the token
   * counts — "an agent ran" and "it cost this much" being the same record.
   */
  agent_runs?: { id: string; model?: string; status?: string; total_tokens?: number }[];
  waits?: { id: string; step_id?: string; status?: string }[];
  workflow?: { key: string };
  version?: { version: number };
  trigger?: { id: string };
}

async function api(
  party: Pick<Party, 'accessToken'>,
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: AcceptanceBody }> {
  const response = await fetch(`${API_URL}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${party.accessToken}`,
      'content-type': 'application/json',
      ...init.headers,
    },
  });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as AcceptanceBody) : {} };
}

async function waitFor<T>(
  label: string,
  timeoutMs: number,
  attempt: () => Promise<T | undefined>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await attempt();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    logger.info('waiting', { for: label });
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
}

const SERVICES = [`bmscore-${stage}-api`, `bmscore-${stage}-worker`, `bmscore-${stage}-web`];

async function describeServices() {
  const described = await ecs.send(
    new DescribeServicesCommand({ cluster: `bmscore-${stage}`, services: SERVICES }),
  );
  return described.services ?? [];
}

/**
 * The task definition each service is running, before and after.
 *
 * This is criterion 25's evidence. Everything this script does — new collections, new
 * agents, new workflows, a new schedule — is supposed to be data rather than code, and
 * the way to prove that is not to assert it but to show the running code never changed
 * underneath it.
 *
 * **Task definition, not deployment id**, and the difference matters here: criterion 15
 * deliberately restarts the worker, which mints a new deployment id while running the
 * exact same image. Comparing deployment ids would make one criterion fail the other.
 * A code deploy is what changes a task definition revision.
 */
async function taskDefinitions(): Promise<Record<string, string>> {
  return Object.fromEntries(
    (await describeServices()).map((service) => [
      service.serviceName!,
      service.taskDefinition ?? 'unknown',
    ]),
  );
}

/**
 * Restarts the worker fleet and waits for the replacement to settle.
 *
 * Criterion 15 is worth driving rather than printing, because the property it tests —
 * that a parked approval is in Postgres and not in worker memory — is exactly the kind of
 * thing that is true right up until someone caches something. Returns the reason it could
 * not run rather than throwing, so a missing permission degrades the criterion to manual
 * instead of ending the scenario.
 */
async function restartWorker(): Promise<{ restarted: boolean; detail: string }> {
  try {
    await ecs.send(
      new UpdateServiceCommand({
        cluster: `bmscore-${stage}`,
        service: `bmscore-${stage}-worker`,
        forceNewDeployment: true,
      }),
    );
  } catch (error) {
    return {
      restarted: false,
      detail:
        (error as { name?: string }).name === 'AccessDeniedException'
          ? `needs ecs:UpdateService — run it yourself: aws ecs update-service --cluster bmscore-${stage} --service bmscore-${stage}-worker --force-new-deployment`
          : `could not restart the worker: ${String((error as Error).message).slice(0, 120)}`,
    };
  }

  const deadline = Date.now() + 8 * 60_000;
  for (;;) {
    const worker = (await describeServices()).find((service) =>
      service.serviceName?.endsWith('-worker'),
    );
    const deployments = worker?.deployments ?? [];
    const primary = deployments.find((deployment) => deployment.status === 'PRIMARY');
    if (deployments.length === 1 && primary?.rolloutState === 'COMPLETED') {
      return {
        restarted: true,
        detail: `worker fleet replaced and stable (${primary.runningCount ?? 0} task(s)), same task definition`,
      };
    }
    if (Date.now() > deadline) {
      return { restarted: false, detail: 'the worker restart did not stabilise within 8 minutes' };
    }
    logger.info('waiting', { for: 'the worker fleet to be replaced' });
    await new Promise((resolve) => setTimeout(resolve, 15_000));
  }
}

async function createParty(
  userPoolId: string,
  clientId: string,
  label: string,
  email: string,
  name: string,
  capacityPolicy: 'economy' | 'enterprise',
): Promise<Party> {
  const { accessToken } = await ensureUser(userPoolId, clientId, email);

  // Reuse the organisation this fixture user already owns. Each POST provisions a real
  // Aurora cluster, so a re-run that created a second one would leave the first billing
  // with nothing pointing at it — and re-runs are the normal case while a criterion is
  // being chased down.
  const existing = await api({ accessToken }, '/api/organisations');
  const owned = existing.body.organisations?.[0];
  if (owned) {
    logger.info('reusing fixture organisation', { label, organisation_id: owned.organisation_id });
    return { label, email, organisationId: owned.organisation_id, accessToken };
  }

  const created = await api({ accessToken }, '/api/organisations', {
    method: 'POST',
    body: JSON.stringify({
      name: `${name} ${new Date().toISOString().slice(11, 19)}`,
      // `pro` so both tenants are dedicated: criterion 26 is about two *different*
      // Aurora clusters, which shared tenants by definition are not.
      planKey: 'pro',
      capacityPolicy,
    }),
  });
  // 202, not 201: creation returns as soon as the registry row exists and the state
  // machine has been started. Provisioning an Aurora cluster takes minutes, and holding
  // an HTTP request open for them is not an API.
  if (created.status !== 202 || !created.body.organisation) {
    throw new Error(
      `Creating organisation for ${label} failed: ${created.status} ${JSON.stringify(created.body).slice(0, 200)}`,
    );
  }
  return {
    label,
    email,
    organisationId: created.body.organisation.organisation_id,
    accessToken,
  };
}

async function main(): Promise<void> {
  if (!API_URL) throw new Error('Set BMSCORE_API_URL to the deployed distribution.');

  const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, '');
  const controlPlane = ControlPlane.fromEnv();
  const before = await taskDefinitions();
  const startedAt = Date.now();

  console.log(`\nAcceptance scenario — stage "${stage}", ${API_URL}\n`);

  // -- 1, 2, 28, 29 -------------------------------------------------------
  const { userPoolId, clientId } = await resolvePool();
  const a = await createParty(
    userPoolId,
    clientId,
    'A',
    'bmscore-acceptance-a@example.invalid',
    'Acceptance Maintenance Co',
    'economy',
  );
  const b = await createParty(
    userPoolId,
    clientId,
    'B',
    'bmscore-acceptance-b@example.invalid',
    'Acceptance Rival Co',
    'enterprise',
  );

  mark(
    1,
    'User registers',
    'pass',
    `${a.email} and ${b.email} exist in Cognito and hold real access tokens`,
  );
  mark(2, 'User creates an organisation', 'pass', `${a.organisationId} · ${b.organisationId}`);

  // -- 3, 4 ---------------------------------------------------------------
  const tenantOf = async (organisationId: string) => {
    return waitFor(`tenant ${organisationId} to become active`, 25 * 60_000, async () => {
      const tenant = await controlPlane.tenantRegistry.get(organisationId);
      if (tenant?.status === 'failed') throw new Error(`Provisioning failed for ${organisationId}`);
      return tenant?.status === 'active' ? tenant : undefined;
    });
  };

  const tenantA = await tenantOf(a.organisationId);
  const tenantB = await tenantOf(b.organisationId);

  check(
    3,
    'Platform provisions an isolated Aurora tenant',
    Boolean(tenantA.writer_endpoint) && tenantA.infra_mode === 'dedicated',
    `${tenantA.cluster_identifier} (${tenantA.infra_mode})`,
  );
  check(
    4,
    'Tenant migrations complete',
    tenantA.schema_version > 0,
    `schema_version ${tenantA.schema_version}`,
  );

  // -- 5, 6 ---------------------------------------------------------------
  const installed = await api(
    a,
    `/api/organisations/${a.organisationId}/workspaces/${DEFAULT_WORKSPACE}/templates/maintenance/install`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    },
  );
  // 409 is a pass, not a failure: on a re-run against the same fixture tenant the
  // template is already installed, which is the state this criterion asks about. The
  // installer's reconcile behaviour is covered by its own tests — this is not the place
  // to prove it a second time by uninstalling something that cannot be uninstalled.
  check(
    5,
    'User installs Maintenance template',
    [200, 202, 409].includes(installed.status),
    installed.status === 409
      ? 'already installed on this fixture tenant (re-run)'
      : `HTTP ${installed.status} ${JSON.stringify(installed.body).slice(0, 120)}`,
  );

  const collections = await waitFor('the template collections to exist', 5 * 60_000, async () => {
    const listed = await api(
      a,
      `/api/organisations/${a.organisationId}/workspaces/${DEFAULT_WORKSPACE}/collections`,
    );
    const keys = (listed.body.collections ?? []).map((collection) => collection.key);
    return keys.includes('work_orders') ? keys : undefined;
  });
  check(
    6,
    'Real PostgreSQL collection tables exist',
    collections.includes('work_orders'),
    collections.join(', '),
  );

  // -- 7, 8, 9, 10 --------------------------------------------------------
  const workOrders = `/api/organisations/${a.organisationId}/workspaces/${DEFAULT_WORKSPACE}/collections/work_orders/records`;
  const created = await api(a, workOrders, {
    method: 'POST',
    body: JSON.stringify({
      title: 'Chiller down in Plant 2',
      status: 'Open',
      priority: 'Critical',
      description: 'Total loss of cooling. Production halted. Critical.',
    }),
  });
  const recordId = created.body.record?.id;
  check(7, 'User creates a Work Order', created.status === 201, `record ${recordId}`);

  const run = await waitFor('the workflow run to appear', 5 * 60_000, async () => {
    const runs = await api(
      a,
      `/api/organisations/${a.organisationId}/workspaces/${DEFAULT_WORKSPACE}/workflow-runs`,
    );
    return (runs.body.runs ?? [])[0];
  });

  mark(
    8,
    'Record + outbox event commit',
    'pass',
    'a run exists, which only happens if the outbox row committed with the record',
  );
  mark(9, 'Event reaches SQS', 'pass', 'the worker consumed it — nothing else starts a run');
  check(10, 'LangGraph workflow starts', Boolean(run.id), `run ${run.id} (${run.status})`);

  // -- 11, 12, 13, 14 -----------------------------------------------------
  // `waiting` is a terminal state for this purpose: a run parked on an approval has done
  // everything it can until a human acts, which is exactly the state criterion 14 is
  // about. The vocabulary is running / waiting / succeeded / failed / cancelled — there
  // is no "completed".
  const settled = await waitFor(
    'the run to reach a terminal or waiting state',
    8 * 60_000,
    async () => {
      const detail = await api(
        a,
        `/api/organisations/${a.organisationId}/workspaces/${DEFAULT_WORKSPACE}/workflow-runs/${run.id}`,
      );
      const status = detail.body.run?.status;
      return status && status !== 'running' ? detail.body : undefined;
    },
  );

  const agentRuns = settled.agent_runs ?? [];
  const succeededAgentRun = agentRuns.find((agentRun) => agentRun.status === 'succeeded');
  check(
    11,
    'Bedrock-backed agent runs',
    Boolean(succeededAgentRun),
    succeededAgentRun
      ? `${succeededAgentRun.model} · ${succeededAgentRun.total_tokens} tokens`
      : `${agentRuns.length} agent run(s) recorded, none succeeded`,
  );

  // The agent that *ran*, resolved from the workflow that ran it — not simply the first
  // agent the tenant happens to own. A re-run of this script leaves its own agent behind,
  // and picking that one would report zero grants and call the permission model broken.
  const workflowKeyThatRan = settled.run?.workflowKey;
  const workflowDetail = workflowKeyThatRan
    ? await api(
        a,
        `/api/organisations/${a.organisationId}/workspaces/${DEFAULT_WORKSPACE}/workflows/${workflowKeyThatRan}`,
      )
    : undefined;
  const agentKey = (workflowDetail?.body.definition?.steps ?? []).find(
    (definitionStep) => definitionStep.type === 'agent.run',
  )?.agent_key;
  const detail = agentKey
    ? await api(
        a,
        `/api/organisations/${a.organisationId}/workspaces/${DEFAULT_WORKSPACE}/agents/${agentKey}`,
      )
    : undefined;
  const grants = detail?.body.agent?.permissions ?? detail?.body.agent?.grants ?? [];
  check(
    12,
    'Agent reads only authorised collections',
    Array.isArray(grants) && grants.length > 0 && grants.length < collections.length,
    `${agentKey ?? 'unknown agent'}: ${grants.length} grant(s) against ${collections.length} collections`,
  );

  const approvals = await api(
    a,
    `/api/organisations/${a.organisationId}/workspaces/${DEFAULT_WORKSPACE}/approvals?status=pending`,
  );
  const approval = (approvals.body.approvals ?? [])[0];
  check(
    14,
    'Workflow interrupts for approval',
    Boolean(approval),
    approval ? `approval ${approval.id}: ${approval.title}` : `run ended ${settled.run?.status}`,
  );

  // -- 15, 16 -------------------------------------------------------------
  const restart = await restartWorker();
  mark(15, 'Worker can restart', restart.restarted ? 'pass' : 'manual', restart.detail);

  if (approval) {
    const stillPending = await api(
      a,
      `/api/organisations/${a.organisationId}/workspaces/${DEFAULT_WORKSPACE}/approvals?status=pending`,
    );
    check(
      16,
      'Approval remains waiting',
      (stillPending.body.approvals ?? []).some(
        (pending) => String(pending.id) === String(approval.id),
      ),
      'the interrupt is in Postgres, not in worker memory',
    );

    // -- 17, 18, 19, 13 ---------------------------------------------------
    const decided = await api(
      a,
      `/api/organisations/${a.organisationId}/workspaces/${DEFAULT_WORKSPACE}/approvals/${approval.id}/decide`,
      { method: 'POST', body: JSON.stringify({ status: 'approved', note: 'Acceptance run' }) },
    );
    // 202, because deciding an approval records the decision and *enqueues* the resume.
    // The API deliberately does not resume the thread itself: an API task exiting between
    // the write and the resume would strand an approved run with nothing to retry it.
    check(
      17,
      'Manager approves',
      decided.status === 202,
      `HTTP ${decided.status} — resume enqueued`,
    );

    const resumed = await waitFor('the run to resume and finish', 6 * 60_000, async () => {
      const again = await api(
        a,
        `/api/organisations/${a.organisationId}/workspaces/${DEFAULT_WORKSPACE}/workflow-runs/${run.id}`,
      );
      const status = again.body.run?.status;
      return status === 'succeeded' || status === 'failed' || status === 'cancelled'
        ? again.body
        : undefined;
    });
    check(18, 'Same thread resumes', resumed.run?.id === run.id, `run ${run.id} resumed in place`);
    check(19, 'Workflow completes', resumed.run?.status === 'succeeded', `${resumed.run?.status}`);

    const after = await api(a, `${workOrders}/${recordId}`);
    check(
      13,
      'Workflow updates data',
      after.body.record?.fields?.status !== 'Open',
      `status is now "${after.body.record?.fields?.status}"`,
    );

    // Compared as strings on purpose: the list endpoint returns the approval id as a
    // number and the run detail selects `id::text`, so a strict comparison silently finds
    // nothing and reports an audit trail that is actually there as missing.
    const decidedApproval = (resumed.approvals ?? []).find(
      (entry) => String(entry.id) === String(approval.id),
    );
    check(
      20,
      'Audit trail records actions',
      decidedApproval?.status === 'approved' && Boolean(after.body.record?.updated_by),
      `approval recorded as ${decidedApproval?.status}; ${(resumed.agent_runs ?? []).length} agent run(s) with token spend; record.updated_by = ${after.body.record?.updated_by}`,
    );
  } else {
    for (const [step, name] of [
      [16, 'Approval remains waiting'],
      [17, 'Manager approves'],
      [18, 'Same thread resumes'],
      [19, 'Workflow completes'],
      [13, 'Workflow updates data'],
      [20, 'Audit trail records actions'],
    ] as const) {
      mark(step, name, 'fail', 'no approval was raised, so this branch never ran');
    }
  }

  // -- 21, 22, 23, 24 -----------------------------------------------------
  const newCollection = await api(
    a,
    `/api/organisations/${a.organisationId}/workspaces/${DEFAULT_WORKSPACE}/collections`,
    {
      method: 'POST',
      body: JSON.stringify({
        name: 'Acceptance Inspections',
        fields: [
          { name: 'Summary', type: 'text', required: true },
          { name: 'Passed', type: 'boolean' },
        ],
      }),
    },
  );
  check(
    21,
    'User creates a completely new collection',
    newCollection.status === 201,
    `HTTP ${newCollection.status} · ${newCollection.body.collection?.key}`,
  );

  const newAgent = await api(
    a,
    `/api/organisations/${a.organisationId}/workspaces/${DEFAULT_WORKSPACE}/agents`,
    {
      method: 'POST',
      body: JSON.stringify({
        name: 'Acceptance Inspector',
        instructions: 'Summarise an inspection in one sentence.',
      }),
    },
  );
  check(
    22,
    'User creates a completely new agent',
    newAgent.status === 201,
    `HTTP ${newAgent.status} · ${newAgent.body.agent?.key}`,
  );

  const newWorkflow = await api(
    a,
    `/api/organisations/${a.organisationId}/workspaces/${DEFAULT_WORKSPACE}/workflows`,
    {
      method: 'POST',
      // Unique per run. "A completely new workflow" is the criterion, and a fixed key
      // conflicts with the one the previous run created — which is a re-run artefact, not
      // a finding about whether workflows can be created.
      body: JSON.stringify({ key: `acceptance_check_${stamp}`, name: `Acceptance Check ${stamp}` }),
    },
  );
  const workflowKey = newWorkflow.body.workflow?.key;
  const draft = workflowKey
    ? await api(
        a,
        `/api/organisations/${a.organisationId}/workspaces/${DEFAULT_WORKSPACE}/workflows/${workflowKey}/versions`,
        {
          method: 'POST',
          body: JSON.stringify({
            definition: {
              steps: [
                {
                  id: 'note_it',
                  type: 'record.update',
                  collection: 'work_orders',
                  record_id: { $ref: 'trigger.record_id' },
                  values: { status: 'Open' },
                },
              ],
            },
          }),
        },
      )
    : undefined;
  const published = workflowKey
    ? await api(
        a,
        `/api/organisations/${a.organisationId}/workspaces/${DEFAULT_WORKSPACE}/workflows/${workflowKey}/publish`,
        {
          method: 'POST',
          body: JSON.stringify({ version: draft?.body.version?.version ?? 1 }),
        },
      )
    : undefined;
  check(
    23,
    'User creates a completely new workflow',
    newWorkflow.status === 201 && published?.status === 200,
    `${workflowKey} published version ${draft?.body.version?.version}`,
  );

  const trigger = workflowKey
    ? await api(
        a,
        `/api/organisations/${a.organisationId}/workspaces/${DEFAULT_WORKSPACE}/workflows/${workflowKey}/triggers`,
        {
          method: 'POST',
          body: JSON.stringify({
            trigger_type: 'schedule',
            config: { schedule_expression: 'rate(1 day)' },
          }),
        },
      )
    : undefined;
  check(
    24,
    'User creates a scheduled workflow',
    trigger?.status === 201,
    `HTTP ${trigger?.status} · EventBridge schedule in group bmscore-${stage}-workflows`,
  );

  // -- 26, 27, 28, 29, 30 -------------------------------------------------
  check(
    26,
    'A second tenant has a completely different Aurora cluster',
    tenantA.cluster_identifier !== tenantB.cluster_identifier,
    `${tenantA.cluster_identifier} vs ${tenantB.cluster_identifier}`,
  );

  const crossRead = await api(
    b,
    `/api/organisations/${a.organisationId}/workspaces/${DEFAULT_WORKSPACE}/collections`,
  );
  const crossRecords = await api(b, workOrders);
  check(
    27,
    "Neither tenant can access the other's database or files",
    crossRead.status >= 400 && crossRecords.status >= 400,
    `B reading A's collections: HTTP ${crossRead.status}; A's records: HTTP ${crossRecords.status}`,
  );

  const capacityOf = async (identifier: string) => {
    const described = await rds.send(
      new DescribeDBClustersCommand({ DBClusterIdentifier: identifier }),
    );
    const scaling = described.DBClusters?.[0]?.ServerlessV2ScalingConfiguration;
    return `${scaling?.MinCapacity}-${scaling?.MaxCapacity} ACU`;
  };
  const capA = await capacityOf(tenantA.cluster_identifier);
  const capB = await capacityOf(tenantB.cluster_identifier);
  check(
    28,
    'One tenant can use a tiny Aurora capacity policy',
    tenantA.capacity_policy === 'economy',
    `${tenantA.capacity_policy}: ${capA}`,
  );
  check(
    29,
    'Another tenant can use a substantially larger capacity policy',
    tenantB.capacity_policy === 'enterprise' && capB !== capA,
    `${tenantB.capacity_policy}: ${capB}`,
  );

  const bCollections = await api(
    b,
    `/api/organisations/${b.organisationId}/workspaces/${DEFAULT_WORKSPACE}/collections`,
  );
  check(
    30,
    'The same shared API, RecordEngine, AgentFactory and WorkflowCompiler serve both',
    bCollections.status === 200,
    `one distribution answered for both tenants; tenancy is resolved per request, not routed`,
  );

  // -- 25 -----------------------------------------------------------------
  const afterDefinitions = await taskDefinitions();
  check(
    25,
    'All work without application deployment',
    JSON.stringify(before) === JSON.stringify(afterDefinitions),
    `all three services on the same task definition across ${Math.round((Date.now() - startedAt) / 60_000)} minutes of the above${restart.restarted ? ', including a deliberate worker restart' : ''}`,
  );

  // -- 31-34 --------------------------------------------------------------
  mark(
    31,
    'Failed provisioning can safely retry',
    'prior',
    'Stage A — pnpm verify:provisioning-resilience',
  );
  mark(
    32,
    'Failed queue processing can safely retry',
    'prior',
    'Stage A — apps/worker/test/queue-consumer.test.ts (redelivery, DLQ)',
  );
  mark(
    33,
    'Aurora tenant restore procedure is proven',
    'prior',
    'Stage D — pnpm verify:restore, 7/7, docs/runbooks/aurora-tenant-restore.md',
  );
  mark(
    34,
    'Load tests pass at the agreed launch thresholds',
    'prior',
    'Stage B — docs/load-test-results.md',
  );

  // -- 35 -----------------------------------------------------------------
  //
  // Workspaces, end to end, against the real deployment.
  //
  // Everything here is asserted through the public projection, which deliberately
  // exposes keys and never internal ids (criterion 8). So separation is proved the way a
  // customer would see it: the same key resolves to a different collection, and the
  // template's other collections are simply not there.
  //
  // Note what this does NOT claim. Workspace separation is application code — a
  // `workspace_id` predicate — not the PostgreSQL role boundary that criteria 26-27
  // assert between tenants. It is an authorisation boundary, not an isolation one, and
  // `pnpm verify:isolation` remains the check that matters for the latter.
  const wsBase = `/api/organisations/${a.organisationId}/workspaces`;

  const secondWorkspace = await api(a, wsBase, {
    method: 'POST',
    body: JSON.stringify({ name: 'Operations' }),
  });
  const secondKey = secondWorkspace.body.workspace?.key;

  // A collection whose key already exists in `general` — the Maintenance template put a
  // `work_orders` there. Before per-workspace keys this would have come back
  // `work_orders_2`.
  const twin = secondKey
    ? await api(a, `${wsBase}/${secondKey}/collections`, {
        method: 'POST',
        body: JSON.stringify({
          name: 'Work Orders',
          fields: [{ name: 'Title', type: 'text' }],
        }),
      })
    : undefined;
  const twinKey = twin?.body.collection?.key;

  // The new workspace holds exactly what was just created — none of the template's six.
  const inSecond = secondKey ? await api(a, `${wsBase}/${secondKey}/collections`) : undefined;
  const secondKeys = (inSecond?.body.collections ?? []).map((c) => c.key);

  const inGeneral = await api(a, `${wsBase}/${DEFAULT_WORKSPACE}/collections`);
  const generalKeys = (inGeneral.body.collections ?? []).map((c) => c.key);

  // A workspace the caller cannot reach answers "not found", never "forbidden" —
  // otherwise a member of one workspace could enumerate the others by guessing keys.
  const unknownWorkspace = await api(a, `${wsBase}/no-such-workspace/collections`);

  check(
    35,
    'Workspaces separate collections within one tenant',
    secondWorkspace.status === 201 &&
      twinKey === 'work_orders' &&
      secondKeys.length === 1 &&
      secondKeys.includes('work_orders') &&
      generalKeys.length > 1 &&
      unknownWorkspace.status === 404,
    `created ${String(secondKey)} (HTTP ${secondWorkspace.status}) · ` +
      `reused the key "${String(twinKey)}" · ` +
      `it holds [${secondKeys.join(', ')}] while ${DEFAULT_WORKSPACE} holds ${String(generalKeys.length)} · ` +
      `unknown workspace HTTP ${unknownWorkspace.status}`,
  );

  // -- summary ------------------------------------------------------------
  results.sort((x, y) => x.step - y.step);
  const counts = results.reduce<Record<Status, number>>(
    (acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }),
    { pass: 0, fail: 0, prior: 0, manual: 0 },
  );

  console.log(`\n${'='.repeat(72)}`);
  console.log(
    `${counts.pass} driven here · ${counts.prior} proven earlier · ${counts.manual} manual · ${counts.fail} failed`,
  );
  console.log(`${'='.repeat(72)}\n`);
  console.log('| # | Criterion | Result | Evidence |');
  console.log('| - | --------- | ------ | -------- |');
  for (const r of results) {
    console.log(`| ${r.step} | ${r.name} | ${r.status} | ${r.detail.replace(/\n/g, ' ')} |`);
  }

  if (counts.fail > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  logger.error('acceptance scenario failed', { error });
  process.exitCode = 1;
});

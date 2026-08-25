/**
 * Workflow events per minute, and simultaneous workflows (plan.md Phase 6).
 *
 * The path under test is the whole asynchronous spine, not one request:
 *
 *   record write -> transactional outbox row -> SQS -> worker -> WorkflowRunner -> run row
 *
 * Only the first hop is an HTTP request. Everything after it happens in the worker, so
 * the number that matters is not request latency but *event-to-completion* — how long
 * after a record is created its workflow run reaches a terminal state. That is the
 * measurement that sizes worker count and SQS scaling, and no HTTP metric shows it.
 *
 * Throughput here is bounded by the worker, which is deliberately one task consuming a
 * FIFO queue. Expect this to saturate far earlier than records-crud.js, and expect the
 * SQS backlog to be where it shows — that is the finding, not a failure.
 */
import { Trend, Counter, Rate } from 'k6/metrics';
import { sleep } from 'k6';
import { http, SHARED, partyFor, authHeaders, org, expectOk, COMMON_THRESHOLDS } from './config.js';

const triggerToTerminal = new Trend('workflow_event_to_terminal_ms', true);
const runsStarted = new Counter('workflow_runs_started');
const runsCompleted = new Counter('workflow_runs_completed');
const runsTimedOut = new Rate('workflow_runs_timed_out');

export const options = {
  scenarios: {
    workflows: {
      // Arrival rate, not VUs: workflow load is "events per minute" in plan.md's terms,
      // and a rate executor states that directly instead of inferring it from how fast
      // each VU happens to loop.
      executor: 'ramping-arrival-rate',
      startRate: 6,
      timeUnit: '1m',
      preAllocatedVUs: 10,
      maxVUs: 40,
      stages: [
        { duration: '2m', target: 6 },
        { duration: '2m', target: 30 },
        { duration: '2m', target: 60 },
      ],
    },
  },
  thresholds: {
    ...COMMON_THRESHOLDS,
    // A run that never finishes is the failure mode worth catching; latency is a
    // measurement, so it is not gated.
    workflow_runs_timed_out: ['rate<0.20'],
  },
};

/** One collection with a published record.created workflow, per party. */
export function setup() {
  const fixtures = {};

  for (const party of SHARED) {
    const created = http.post(
      org(party, '/collections'),
      JSON.stringify({
        name: `Load Triggers ${Date.now()}`,
        fields: [
          { name: 'Title', type: 'text', required: true },
          { name: 'Status', type: 'single_select', options: { choices: ['Open', 'Closed'] } },
        ],
      }),
      authHeaders(party),
    );
    if (created.status >= 300) {
      throw new Error(`setup: collection failed ${created.status} ${created.body}`);
    }
    const collection = JSON.parse(created.body).collection;

    const workflow = http.post(
      org(party, '/workflows'),
      JSON.stringify({ key: `load_close_${Date.now()}`, name: 'Load: close on create' }),
      authHeaders(party),
    );
    if (workflow.status >= 300) {
      throw new Error(`setup: workflow failed ${workflow.status} ${workflow.body}`);
    }
    const wf = JSON.parse(workflow.body).workflow;

    // A single record.update step. No agent call: this scenario measures the queue and
    // the runner, and a model in the path would measure Bedrock instead.
    const draft = http.post(
      org(party, `/workflows/${wf.key}/versions`),
      JSON.stringify({
        definition: {
          steps: [
            {
              id: 'close',
              type: 'record.update',
              collection: collection.key,
              record_id: { $ref: 'trigger.record_id' },
              values: { status: 'Closed' },
              next: null,
            },
          ],
        },
      }),
      authHeaders(party),
    );
    if (draft.status >= 300) throw new Error(`setup: draft failed ${draft.status} ${draft.body}`);

    const published = http.post(
      org(party, `/workflows/${wf.key}/publish`),
      JSON.stringify({ version: JSON.parse(draft.body).version.version }),
      authHeaders(party),
    );
    if (published.status >= 300) {
      throw new Error(`setup: publish failed ${published.status} ${published.body}`);
    }

    const trigger = http.post(
      org(party, `/workflows/${wf.key}/triggers`),
      JSON.stringify({ trigger_type: 'record.created', config: { collection: collection.key } }),
      authHeaders(party),
    );
    if (trigger.status >= 300) {
      throw new Error(`setup: trigger failed ${trigger.status} ${trigger.body}`);
    }

    fixtures[party.organisationId] = { collection: collection.key, workflow: wf.key };
  }

  return { fixtures };
}

export default function triggerWorkflow(data) {
  const party = partyFor(__VU);
  const fixture = data.fixtures[party.organisationId];
  if (!fixture) return;

  const startedAt = Date.now();
  const created = http.post(
    org(party, `/collections/${fixture.collection}/records`),
    JSON.stringify({ title: `Trigger VU ${__VU} #${__ITER}`, status: 'Open' }),
    authHeaders(party),
  );
  if (!expectOk(created, 'create triggering record')) return;
  runsStarted.add(1);

  const recordId = JSON.parse(created.body).record.id;

  // Poll for the run to reach a terminal state. The budget is generous because a
  // saturated worker is the expected result at the top plateau, and a short budget would
  // report that as an error rather than as the backlog it is.
  for (let attempt = 0; attempt < 60; attempt += 1) {
    sleep(1);
    const runs = http.get(org(party, '/workflow-runs?limit=50'), authHeaders(party));
    if (runs.status !== 200) continue;

    // `input` is the trigger payload the run was started with — `run.trigger` does not
    // exist on the wire. Getting this wrong is silent: every run completes correctly and
    // the poll matches nothing, so the scenario reports 100% timeouts against a system
    // that is working perfectly.
    const match = (JSON.parse(runs.body).runs || []).find(
      (run) => run.input && run.input.record_id === recordId,
    );
    if (match && (match.status === 'succeeded' || match.status === 'failed')) {
      triggerToTerminal.add(Date.now() - startedAt);
      runsCompleted.add(1);
      runsTimedOut.add(false);
      return;
    }
  }

  // Not a crash — a run still queued when the budget expired. Counted, so the rate shows
  // where the worker stopped keeping up.
  runsTimedOut.add(true);
}

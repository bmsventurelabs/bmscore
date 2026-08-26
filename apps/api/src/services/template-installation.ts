/**
 * Starts a template installation (plan.md §39).
 *
 * Templates install into an **already-active** tenant, on demand, rather than as a step
 * inside tenant provisioning. That is a deliberate departure from §9's sequence, taken
 * so an owner can try a template, add a second one, or install nothing at all — none of
 * which is possible when the choice is fixed at organisation-creation time. Organisation
 * creation is untouched by this file.
 *
 * Installation is slow and does real DDL, so it runs out of band:
 *
 *   AWS   — a Step Functions execution runs the one-shot ECS task, exactly as tenant
 *           migrations do. An API task exiting mid-install does not strand it.
 *   local — no Step Functions exists, so the install runs in-process. The same
 *           `provisioningStateMachineArn`-style presence check the provisioning service
 *           already uses is what distinguishes the two (plan.md §53).
 */
import { SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import { MetadataCache } from '@bmscore/records';
import { TemplateInstaller, type TemplateKey } from '@bmscore/templates';
import { optionalEnv } from '@bmscore/shared';
import type { TenantRuntime } from '@bmscore/tenant-runtime';
import type { WorkspaceScope } from '@bmscore/workspaces';
import type { AppContext } from '../context.js';

let cachedClient: SFNClient | undefined;

function sfnClient(region: string): SFNClient {
  cachedClient ??= new SFNClient({ region });
  return cachedClient;
}

export interface TemplateInstallationInput {
  organisationId: string;
  tenantId: string;
  templateKey: TemplateKey;
  runtime: TenantRuntime;
  /** The workspace to install into. Travels to Step Functions as `workspaceKey`. */
  scope: WorkspaceScope;
  requestedBy: string;
}

/**
 * Runs or schedules the install, and records the outcome.
 *
 * The caller has already claimed the `template_installations` row, so this owns moving
 * it off `installing` — to `installed` when the local path finishes, or to `failed` when
 * either path cannot proceed. On AWS the state machine owns the terminal status, because
 * the work outlives this request.
 */
export async function startTemplateInstallation(
  context: AppContext,
  input: TemplateInstallationInput,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ mode: 'remote' | 'local'; executionArn?: string }> {
  const stateMachineArn = context.templateInstallStateMachineArn;

  if (!stateMachineArn) {
    await installInProcess(context, input);
    return { mode: 'local' };
  }

  try {
    const client = sfnClient(optionalEnv('AWS_REGION', context.region, env));
    const execution = await client.send(
      new StartExecutionCommand({
        stateMachineArn,
        // Deterministic name: Step Functions rejects a duplicate outright, which is the
        // outer idempotency layer above the conditional DynamoDB claim — the same
        // two-layer shape `startTenantProvisioning` uses.
        name: `install-${input.organisationId}-${input.scope.workspaceKey}-${input.templateKey}`.slice(
          0,
          80,
        ),
        input: JSON.stringify({
          organisationId: input.organisationId,
          tenantId: input.tenantId,
          templateKey: input.templateKey,
          // The task installs into this workspace, and the state machine's failure
          // handler builds the sort key from it. Both need it in the payload.
          workspaceKey: input.scope.workspaceKey,
          stage: context.stage,
          databaseName: input.runtime.databaseName,
          writerEndpoint: input.runtime.writerEndpoint,
          appSecretArn: input.runtime.secretArn,
        }),
      }),
    );

    if (execution.executionArn) {
      await context.controlPlane.templateInstallations.setStatus(
        input.organisationId,
        input.scope.workspaceKey,
        input.templateKey,
        'installing',
        { executionArn: execution.executionArn },
      );
    }

    return {
      mode: 'remote',
      ...(execution.executionArn ? { executionArn: execution.executionArn } : {}),
    };
  } catch (error) {
    await recordFailure(context, input, error);
    throw error;
  }
}

/**
 * The local path: install synchronously, inside the request.
 *
 * Acceptable only because there is no Step Functions to hand it to. It is the same
 * `TemplateInstaller`, against the same services — no local branch reaches into the
 * installer itself (Appendix D4.5's principle).
 */
async function installInProcess(
  context: AppContext,
  input: TemplateInstallationInput,
): Promise<void> {
  try {
    const installer = new TemplateInstaller({
      connections: context.connections,
      // A cache of its own: installation creates collections in a loop and must see
      // each one immediately, without disturbing the request-serving cache's TTL.
      metadata: new MetadataCache({ ttlMs: 1 }),
      models: context.models,
      logger: context.logger,
    });

    await installer.install(input.scope, input.templateKey, {
      actor: { type: 'system', id: 'template-installer' },
      requestId: `install-${input.templateKey}`,
    });

    // The tenant's collection metadata changed underneath the request-serving cache.
    context.metadata.invalidate(input.runtime.tenantId);

    await context.controlPlane.templateInstallations.setStatus(
      input.organisationId,
      input.scope.workspaceKey,
      input.templateKey,
      'installed',
    );
  } catch (error) {
    await recordFailure(context, input, error);
    throw error;
  }
}

async function recordFailure(
  context: AppContext,
  input: TemplateInstallationInput,
  error: unknown,
): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  context.logger.error('template installation failed', {
    organisation_id: input.organisationId,
    template_key: input.templateKey,
    error,
  });

  // Best effort — never let bookkeeping mask the original failure.
  await context.controlPlane.templateInstallations
    .setStatus(input.organisationId, input.scope.workspaceKey, input.templateKey, 'failed', {
      error: message,
    })
    .catch(() => undefined);
}

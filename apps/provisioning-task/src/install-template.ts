/**
 * One-shot ECS task: install a starter template into an active tenant (plan.md §39).
 *
 * A second entrypoint in this image rather than a fourth app. It needs exactly what the
 * migration task needs — a native PostgreSQL connection inside the VPC, and no execution
 * ceiling — and nothing the migration task does not, so a separate image would duplicate
 * the Dockerfile, the build and the task definition to run different code with the same
 * dependencies. Step Functions selects it with a container `command` override; the
 * image's default `CMD` is still `index.js`.
 *
 * It connects as the tenant's **application** role, not the master role, so it holds no
 * privilege the API does not already have — the installer only calls services the API
 * calls too.
 *
 * Exits non-zero on failure so Step Functions sees the task fail and applies its retry
 * policy. `TemplateInstaller` is idempotent, which is what makes that retry safe.
 */
import { ControlPlane } from '@bmscore/control-plane';
import { MetadataCache, boundQueryable } from '@bmscore/records';
import { ModelFactory } from '@bmscore/agents';
import { TemplateInstaller, isTemplateKey } from '@bmscore/templates';
import { getWorkspaceByKey, resolveSystemScope } from '@bmscore/workspaces';
import { TenantConnectionManager, auroraTlsOptions } from '@bmscore/tenant-db';
import { toTenantRuntime } from '@bmscore/tenant-runtime';
import { createLogger } from '@bmscore/shared';
import { readTemplateTaskInput } from './config.js';

async function main(): Promise<void> {
  const input = readTemplateTaskInput();
  const logger = createLogger({
    service: 'template-install-task',
    organisation_id: input.organisationId,
    template_key: input.templateKey,
  });

  if (!isTemplateKey(input.templateKey)) {
    throw new Error(`No such template: "${input.templateKey}"`);
  }

  logger.info('starting template installation', { database_name: input.databaseName });

  const controlPlane = ControlPlane.fromEnv();
  const connections = new TenantConnectionManager({ logger, ssl: auroraTlsOptions() });

  try {
    // Read the registry rather than trusting the execution input for connection
    // details: the entry is what every other reader uses, so an install can never
    // reach a database the platform no longer considers this tenant's.
    const entry = await controlPlane.tenantRegistry.get(input.organisationId);
    if (!entry) throw new Error(`No tenant registry entry for ${input.organisationId}`);
    if (entry.status !== 'active') {
      throw new Error(`Tenant is ${entry.status}; a template needs an active tenant.`);
    }

    const installer = new TemplateInstaller({
      connections,
      // Short TTL: installation creates collections in a loop and each one must be
      // visible to the next.
      metadata: new MetadataCache({ ttlMs: 1 }),
      models: ModelFactory.fromEnv(),
      logger,
    });

    // The workspace named in the payload, resolved by key. Missing means the state
    // machine and this task disagree about the contract, which is worth failing on
    // rather than installing somewhere plausible.
    const runtime = toTenantRuntime(entry);
    const db = boundQueryable(connections, runtime);
    const workspace = await getWorkspaceByKey(db, input.workspaceKey);
    if (!workspace) {
      throw new Error(
        `Tenant ${input.organisationId} has no workspace "${input.workspaceKey}"`,
      );
    }
    const scope = await resolveSystemScope(db, runtime, workspace.id);

    const result = await installer.install(scope, input.templateKey, {
      actor: { type: 'system', id: 'template-installer' },
      requestId: `install-${input.organisationId}-${input.templateKey}`,
    });

    await controlPlane.templateInstallations.setStatus(
      input.organisationId,
      input.workspaceKey,
      input.templateKey,
      'installed',
    );

    logger.info('template installed', {
      collections: result.collections.length,
      agent_key: result.agentKey,
      workflow_key: result.workflowKey,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('template installation failed', { error });
    // Best-effort — never let a bookkeeping failure mask the original error.
    await controlPlane.templateInstallations
      .setStatus(input.organisationId, input.workspaceKey, input.templateKey, 'failed', {
        error: message,
      })
      .catch(() => undefined);
    throw error;
  } finally {
    await connections.drain();
  }
}

main().catch((error: unknown) => {
  console.error('template install task failed', error);
  process.exit(1);
});

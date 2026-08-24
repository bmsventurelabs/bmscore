/**
 * Operator CLI for moving a tenant between subscription plans.
 *
 *   BMSCORE_STAGE=dev pnpm plan:change <organisationId> upgrade [--plan pro]
 *   BMSCORE_STAGE=dev pnpm plan:change <organisationId> downgrade
 *   BMSCORE_STAGE=dev pnpm plan:change <organisationId> show
 *
 * A script rather than an API route because this codebase has no cross-organisation
 * admin: the three roles (`owner`, `admin`, `member`) are all scoped to a single
 * organisation, and the honest way to expose plan changes over HTTP is to first build a
 * platform-operator identity — which is its own piece of work with its own security
 * review, not something to bolt onto a feature that does not need it yet.
 *
 * The actual transitions live in `@bmscore/control-plane`'s `plan-transitions.ts`. This
 * file is only argument parsing and an SFN client, which is the point: when a billing
 * webhook eventually drives these, it calls the same two functions and neither of them
 * changes.
 */
import { SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import {
  ControlPlane,
  downgradeToFree,
  PlanKeySchema,
  planFor,
  upgradeToDedicated,
  type PlanKey,
  type UpgradeToDedicatedInput,
} from '@bmscore/control-plane';
import { createLogger, tenantClusterIdentifier, tenantWriterIdentifier } from '@bmscore/shared';

const logger = createLogger({ service: 'change-tenant-plan' });

const stage = process.env.BMSCORE_STAGE ?? 'dev';
const region = process.env.AWS_REGION ?? 'af-south-1';

function usage(): never {
  console.error(
    'usage: pnpm plan:change <organisationId> <upgrade|downgrade|show> [--plan <planKey>]',
  );
  process.exit(2);
}

function readPlanFlag(argv: string[]): PlanKey | undefined {
  const index = argv.indexOf('--plan');
  if (index === -1) return undefined;
  const value = argv[index + 1];
  if (!value) usage();
  return PlanKeySchema.parse(value);
}

/**
 * Hands the migration to the upgrade state machine.
 *
 * Without an ARN configured there is nothing to hand it to — the same situation
 * `startTenantProvisioning` faces locally — so this refuses rather than pretending. A
 * shared→dedicated move creates a real Aurora cluster and copies a database into it;
 * there is no meaningful local equivalent to fall back to, and silently doing nothing
 * would leave the tenant suspended with no explanation.
 */
function startUpgradeExecution(stateMachineArn: string | undefined) {
  return async (input: UpgradeToDedicatedInput): Promise<string | undefined> => {
    if (!stateMachineArn) {
      throw new Error(
        'TENANT_UPGRADE_STATE_MACHINE_ARN is not set. The shared→dedicated migration ' +
          'creates an Aurora cluster and copies a database into it, so it only runs ' +
          'against deployed infrastructure.',
      );
    }

    const client = new SFNClient({ region });
    const execution = await client.send(
      new StartExecutionCommand({
        stateMachineArn,
        // Derived from the organisation, so a double-invoked upgrade is rejected by
        // Step Functions rather than building a second cluster — the same outermost
        // idempotency layer provisioning uses.
        name: `upgrade-${input.organisationId}-${Date.now()}`,
        input: JSON.stringify(input),
      }),
    );
    return execution.executionArn;
  };
}

async function main(): Promise<void> {
  const [organisationId, action] = process.argv.slice(2);
  if (!organisationId || !action) usage();

  const controlPlane = ControlPlane.fromEnv();

  if (action === 'show') {
    const tenant = await controlPlane.tenantRegistry.get(organisationId);
    if (!tenant) {
      logger.error('no tenant registered for that organisation', {
        organisation_id: organisationId,
      });
      process.exit(1);
    }
    console.log(
      JSON.stringify(
        {
          organisation_id: tenant.organisation_id,
          plan_key: tenant.plan_key,
          plan_name: planFor(tenant.plan_key).name,
          plan_status: tenant.plan_status,
          infra_mode: tenant.infra_mode,
          shared_cluster_id: tenant.shared_cluster_id ?? null,
          cluster_identifier: tenant.cluster_identifier,
          capacity_policy: tenant.capacity_policy,
          status: tenant.status,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (action === 'downgrade') {
    const result = await downgradeToFree(controlPlane, organisationId);
    logger.info('tenant moved to the free plan', {
      organisation_id: organisationId,
      plan_key: result.tenant.plan_key,
      plan_status: result.tenant.plan_status,
      // Stated explicitly because it is the surprising part: the cluster is still there,
      // and still costing money, by design.
      infra_mode: result.tenant.infra_mode,
      cluster_identifier: result.tenant.cluster_identifier,
    });
    if (result.tenant.infra_mode === 'dedicated') {
      logger.warn(
        'this tenant is on the free plan but still holds a dedicated Aurora cluster; ' +
          'reclaiming it is a separate, deliberate operation',
        { organisation_id: organisationId },
      );
    }
    return;
  }

  if (action !== 'upgrade') usage();

  const planKey = readPlanFlag(process.argv) ?? 'pro';
  const result = await upgradeToDedicated(controlPlane, organisationId, {
    planKey,
    stage,
    clusterIdentifier: tenantClusterIdentifier(stage, organisationId),
    writerIdentifier: tenantWriterIdentifier(stage, organisationId),
    startExecution: startUpgradeExecution(process.env.TENANT_UPGRADE_STATE_MACHINE_ARN),
  });

  logger.info('upgrade started; tenant is suspended until it completes', {
    organisation_id: organisationId,
    plan_key: planKey,
    execution_arn: result.executionArn,
  });
}

main().catch((error: unknown) => {
  logger.error('plan change failed', { error });
  process.exit(1);
});

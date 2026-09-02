/**
 * Deployment configuration resolved from CDK context.
 *
 * `stage` drives resource naming and, critically, removal policies: the `dev` stage
 * is built to be torn down and rebuilt cheaply (see `infra:down` / `infra:up`), while
 * any other stage retains stateful resources so a stack deletion cannot destroy
 * customer data.
 */
import { RemovalPolicy } from 'aws-cdk-lib';
import type { Construct } from 'constructs';

export interface BmsCoreConfig {
  stage: string;
  region: string;
  account?: string;
  /** DESTROY on dev, RETAIN elsewhere. */
  removalPolicy: RemovalPolicy;
  isEphemeral: boolean;
  /**
   * Comma-separated model keys the deployment offers (plan.md §24). Empty means the
   * whole catalogue.
   *
   * Worth setting explicitly: Bedrock gates models per account in ways no discovery API
   * reports, so the catalogue can legitimately contain models this account cannot
   * invoke. `pnpm bedrock:check` prints the correct value for an account.
   */
  bedrockAllowedModels: string;
  /** Overrides the catalogue default. Must be one of the allowed keys. */
  bedrockDefaultModel: string;
  /**
   * Comma-separated connector keys this deployment offers (§2.28). Empty means none —
   * connectors are opt-in per stage, not on by default.
   *
   * Deny-by-default at the deployment level, above the per-agent grant. Validated at
   * boot by `resolveAllowedConnectors`, the way `resolveAllowedModels` validates the
   * model allowlist, so a typo fails the deployment rather than the first call.
   */
  connectorAllowlist: string;
  /**
   * Comma-separated channel provider keys this deployment offers ('whatsapp', ...).
   * Empty means none. Same reasoning as `connectorAllowlist`.
   */
  channelAllowlist: string;
  /**
   * Where alarms go. Empty means the alarm topic is still created and every alarm still
   * fires into it — there is simply nobody subscribed yet.
   *
   * Deliberately not defaulted to an address: a subscription that silently goes to the
   * wrong inbox is worse than an obviously empty one, and SNS email subscriptions must
   * be confirmed by the recipient anyway. Set it with
   * `-c alarmEmail=ops@example.com`, or `BMSCORE_ALARM_EMAIL`.
   */
  alarmEmail: string;
}

export function resolveConfig(scope: Construct): BmsCoreConfig {
  const stage = (scope.node.tryGetContext('stage') as string | undefined) ?? 'dev';
  const region =
    (scope.node.tryGetContext('region') as string | undefined) ??
    process.env.CDK_DEPLOY_REGION ??
    process.env.AWS_REGION ??
    // plan.md targets AWS Cape Town (line 42).
    'af-south-1';

  const account =
    (scope.node.tryGetContext('account') as string | undefined) ??
    process.env.CDK_DEPLOY_ACCOUNT ??
    process.env.CDK_DEFAULT_ACCOUNT;

  const isEphemeral = stage === 'dev';

  const bedrockAllowedModels =
    (scope.node.tryGetContext('bedrockAllowedModels') as string | undefined) ??
    process.env.BEDROCK_ALLOWED_MODELS ??
    '';
  const bedrockDefaultModel =
    (scope.node.tryGetContext('bedrockDefaultModel') as string | undefined) ??
    process.env.BEDROCK_DEFAULT_MODEL ??
    '';

  const connectorAllowlist =
    (scope.node.tryGetContext('connectorAllowlist') as string | undefined) ??
    process.env.CONNECTOR_ALLOWLIST ??
    '';
  const channelAllowlist =
    (scope.node.tryGetContext('channelAllowlist') as string | undefined) ??
    process.env.CHANNEL_ALLOWLIST ??
    '';

  const alarmEmail =
    (scope.node.tryGetContext('alarmEmail') as string | undefined) ??
    process.env.BMSCORE_ALARM_EMAIL ??
    '';

  return {
    alarmEmail,
    bedrockAllowedModels,
    bedrockDefaultModel,
    connectorAllowlist,
    channelAllowlist,
    stage,
    region,
    account,
    isEphemeral,
    removalPolicy: isEphemeral ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
  };
}

export function stackName(stage: string, name: string): string {
  return `bmscore-${stage}-${name}`;
}

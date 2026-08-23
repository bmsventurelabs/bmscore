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

  return {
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

/**
 * DynamoDB document-client construction and control-plane table configuration.
 *
 * The client is injectable so the exact same repository code runs against real
 * DynamoDB and against DynamoDB Local in development (plan.md §53) — no branching
 * inside the repositories themselves.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { controlPlaneTableName, optionalEnv, requireEnv } from '@bmscore/shared';

export interface ControlPlaneTables {
  organisations: string;
  memberships: string;
  users: string;
  invitations: string;
  apiKeys: string;
  tenantRegistry: string;
  provisioningJobs: string;
  tenantUsageDaily: string;
  templateInstallations: string;
  sharedClusters: string;
  channelEndpoints: string;
}

export function resolveTableNames(env: NodeJS.ProcessEnv = process.env): ControlPlaneTables {
  const stage = optionalEnv('BMSCORE_STAGE', 'dev', env);
  return {
    organisations: optionalEnv(
      'CONTROL_PLANE_TABLE_ORGANISATIONS',
      controlPlaneTableName(stage, 'organisations'),
      env,
    ),
    memberships: optionalEnv(
      'CONTROL_PLANE_TABLE_MEMBERSHIPS',
      controlPlaneTableName(stage, 'memberships'),
      env,
    ),
    users: optionalEnv('CONTROL_PLANE_TABLE_USERS', controlPlaneTableName(stage, 'users'), env),
    invitations: optionalEnv(
      'CONTROL_PLANE_TABLE_INVITATIONS',
      controlPlaneTableName(stage, 'invitations'),
      env,
    ),
    apiKeys: optionalEnv(
      'CONTROL_PLANE_TABLE_API_KEYS',
      controlPlaneTableName(stage, 'api-keys'),
      env,
    ),
    tenantRegistry: optionalEnv(
      'CONTROL_PLANE_TABLE_TENANT_REGISTRY',
      controlPlaneTableName(stage, 'tenant-registry'),
      env,
    ),
    provisioningJobs: optionalEnv(
      'CONTROL_PLANE_TABLE_PROVISIONING_JOBS',
      controlPlaneTableName(stage, 'provisioning-jobs'),
      env,
    ),
    tenantUsageDaily: optionalEnv(
      'CONTROL_PLANE_TABLE_TENANT_USAGE_DAILY',
      controlPlaneTableName(stage, 'tenant-usage-daily'),
      env,
    ),
    templateInstallations: optionalEnv(
      'CONTROL_PLANE_TABLE_TEMPLATE_INSTALLATIONS',
      controlPlaneTableName(stage, 'template-installations'),
      env,
    ),
    sharedClusters: optionalEnv(
      'CONTROL_PLANE_TABLE_SHARED_CLUSTERS',
      controlPlaneTableName(stage, 'shared-clusters'),
      env,
    ),
    channelEndpoints: optionalEnv(
      'CONTROL_PLANE_TABLE_CHANNEL_ENDPOINTS',
      controlPlaneTableName(stage, 'channel-endpoints'),
      env,
    ),
  };
}

export function createDynamoDocumentClient(
  env: NodeJS.ProcessEnv = process.env,
): DynamoDBDocumentClient {
  /** Set to `http://localhost:8000` by docker-compose to target DynamoDB Local. */
  const endpoint = env.DYNAMODB_ENDPOINT;

  const base = new DynamoDBClient({
    region: optionalEnv('AWS_REGION', 'af-south-1', env),
    ...(endpoint
      ? {
          endpoint,
          // DynamoDB Local ignores these but the SDK still requires a credential chain.
          credentials: {
            accessKeyId: optionalEnv('AWS_ACCESS_KEY_ID', 'local', env),
            secretAccessKey: optionalEnv('AWS_SECRET_ACCESS_KEY', 'local', env),
          },
        }
      : {}),
  });

  return DynamoDBDocumentClient.from(base, {
    marshallOptions: { removeUndefinedValues: true, convertClassInstanceToMap: false },
  });
}

/** Throws early with a clear message when a required table variable is absent. */
export function requireTableName(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return requireEnv(name, env);
}

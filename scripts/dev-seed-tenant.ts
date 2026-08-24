/**
 * Local development seeder (plan.md §53).
 *
 * Creates the control-plane tables in DynamoDB Local, two fixture organisations with
 * different owners, a local Postgres database per organisation, and runs the real
 * tenant migrations against each.
 *
 * This deliberately bypasses Step Functions: emulating Aurora creation locally would
 * be elaborate and would test nothing real. What it does preserve is the part worth
 * testing — two tenants, two databases, two credentials, resolved through the same
 * TenantRuntime and TenantConnectionManager code that runs in production.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  CreateTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
  ResourceNotFoundException,
  type CreateTableCommandInput,
} from '@aws-sdk/client-dynamodb';
import pg from 'pg';
import {
  ControlPlane,
  createDynamoDocumentClient,
  resolveTableNames,
  type Membership,
  type Organisation,
  type TenantRegistryEntry,
} from '@bmscore/control-plane';
import {
  ensureDatabase,
  ensureLoginRole,
  executeFormatted,
  runTenantMigrations,
  schemaVersionFrom,
  setupLangGraphPersistence,
} from '@bmscore/tenant-db';
import { generateDevKeyPair, DevTokenIssuer, type DevKeyPair } from '@bmscore/auth';
import { createLogger, newId, tenantDatabaseName } from '@bmscore/shared';

const logger = createLogger({ service: 'dev-seed' });

/**
 * Development state directory (gitignored). Persisting the signing key means tokens
 * issued by an earlier run keep working across API restarts and re-seeds — otherwise
 * every restart would invalidate whatever token you had pasted into a client.
 */
const STATE_DIR = path.resolve('.bmscore');
const KEYS_FILE = path.join(STATE_DIR, 'dev-auth.json');
const FIXTURES_FILE = path.join(STATE_DIR, 'dev-fixtures.json');

interface SeededTenant {
  userId: string;
  organisationId: string;
  name: string;
}

/**
 * Re-uses the organisation ids from a previous run so repeated seeding converges on
 * the same fixtures instead of accumulating a new pair of organisations each time.
 */
function previousFixtures(): SeededTenant[] {
  try {
    return (JSON.parse(readFileSync(FIXTURES_FILE, 'utf8')) as { tenants: SeededTenant[] }).tenants;
  } catch {
    return [];
  }
}

async function loadOrCreateDevKeys(): Promise<DevKeyPair> {
  try {
    return JSON.parse(readFileSync(KEYS_FILE, 'utf8')) as DevKeyPair;
  } catch {
    const keys = await generateDevKeyPair();
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(KEYS_FILE, JSON.stringify(keys, null, 2));
    logger.info('generated development signing key', { file: KEYS_FILE });
    return keys;
  }
}

const PG_HOST = process.env.DEV_PG_HOST ?? 'localhost';
const PG_PORT = Number(process.env.DEV_PG_PORT ?? 5432);
const PG_SUPERUSER = process.env.DEV_PG_USER ?? 'bmscore';
const PG_PASSWORD = process.env.DEV_PG_PASSWORD ?? 'bmscore_local';
const PG_ADMIN_DB = process.env.DEV_PG_DATABASE ?? 'bmscore_dev';

interface Fixture {
  organisationName: string;
  userId: string;
  email: string;
}

const FIXTURES: Fixture[] = [
  { organisationName: 'Northwind Facilities', userId: 'dev-user-a', email: 'a@example.test' },
  { organisationName: 'Karoo Logistics', userId: 'dev-user-b', email: 'b@example.test' },
];

// ---------------------------------------------------------------------------
// DynamoDB Local: create the control-plane tables CDK would create in AWS.
// ---------------------------------------------------------------------------

async function ensureTable(client: DynamoDBClient, input: CreateTableCommandInput): Promise<void> {
  try {
    await client.send(new DescribeTableCommand({ TableName: input.TableName }));
    logger.debug('table already exists', { table: input.TableName });
    return;
  } catch (error) {
    if (!(error instanceof ResourceNotFoundException)) throw error;
  }
  await client.send(new CreateTableCommand(input));
  logger.info('created table', { table: input.TableName });
}

async function ensureControlPlaneTables(): Promise<void> {
  const tables = resolveTableNames();
  const client = new DynamoDBClient({
    region: process.env.AWS_REGION ?? 'af-south-1',
    endpoint: process.env.DYNAMODB_ENDPOINT ?? 'http://127.0.0.1:8000',
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  });

  const S = 'S' as const;
  const PAY = 'PAY_PER_REQUEST' as const;

  await ensureTable(client, {
    TableName: tables.organisations,
    BillingMode: PAY,
    AttributeDefinitions: [{ AttributeName: 'organisation_id', AttributeType: S }],
    KeySchema: [{ AttributeName: 'organisation_id', KeyType: 'HASH' }],
  });

  await ensureTable(client, {
    TableName: tables.memberships,
    BillingMode: PAY,
    AttributeDefinitions: [
      { AttributeName: 'user_id', AttributeType: S },
      { AttributeName: 'organisation_id', AttributeType: S },
    ],
    KeySchema: [
      { AttributeName: 'user_id', KeyType: 'HASH' },
      { AttributeName: 'organisation_id', KeyType: 'RANGE' },
    ],
    GlobalSecondaryIndexes: [
      {
        IndexName: 'by-organisation',
        KeySchema: [
          { AttributeName: 'organisation_id', KeyType: 'HASH' },
          { AttributeName: 'user_id', KeyType: 'RANGE' },
        ],
        Projection: { ProjectionType: 'ALL' },
      },
    ],
  });

  await ensureTable(client, {
    TableName: tables.tenantRegistry,
    BillingMode: PAY,
    AttributeDefinitions: [{ AttributeName: 'organisation_id', AttributeType: S }],
    KeySchema: [{ AttributeName: 'organisation_id', KeyType: 'HASH' }],
  });

  await ensureTable(client, {
    TableName: tables.provisioningJobs,
    BillingMode: PAY,
    AttributeDefinitions: [
      { AttributeName: 'provisioning_job_id', AttributeType: S },
      { AttributeName: 'organisation_id', AttributeType: S },
      { AttributeName: 'created_at', AttributeType: S },
    ],
    KeySchema: [{ AttributeName: 'provisioning_job_id', KeyType: 'HASH' }],
    GlobalSecondaryIndexes: [
      {
        IndexName: 'by-organisation',
        KeySchema: [
          { AttributeName: 'organisation_id', KeyType: 'HASH' },
          { AttributeName: 'created_at', KeyType: 'RANGE' },
        ],
        Projection: { ProjectionType: 'ALL' },
      },
    ],
  });

  await ensureTable(client, {
    TableName: tables.tenantUsageDaily,
    BillingMode: PAY,
    AttributeDefinitions: [
      { AttributeName: 'organisation_id', AttributeType: S },
      { AttributeName: 'usage_date', AttributeType: S },
    ],
    KeySchema: [
      { AttributeName: 'organisation_id', KeyType: 'HASH' },
      { AttributeName: 'usage_date', KeyType: 'RANGE' },
    ],
  });

  await ensureTable(client, {
    TableName: tables.templateInstallations,
    BillingMode: PAY,
    AttributeDefinitions: [
      { AttributeName: 'organisation_id', AttributeType: S },
      { AttributeName: 'template_key', AttributeType: S },
    ],
    KeySchema: [
      { AttributeName: 'organisation_id', KeyType: 'HASH' },
      { AttributeName: 'template_key', KeyType: 'RANGE' },
    ],
  });

  client.destroy();
}

// ---------------------------------------------------------------------------
// Postgres: one database and one login role per fixture tenant.
// ---------------------------------------------------------------------------

async function ensureTenantDatabase(
  databaseName: string,
  roleName: string,
  password: string,
): Promise<void> {
  const admin = new pg.Client({
    host: PG_HOST,
    port: PG_PORT,
    user: PG_SUPERUSER,
    password: PG_PASSWORD,
    database: PG_ADMIN_DB,
  });
  await admin.connect();

  try {
    await ensureLoginRole(admin, roleName, password);

    if (await ensureDatabase(admin, databaseName, roleName)) {
      logger.info('created tenant database', { database: databaseName });
    }

    await executeFormatted(admin, 'GRANT ALL PRIVILEGES ON DATABASE %I TO %I', [
      databaseName,
      roleName,
    ]);
  } finally {
    await admin.end();
  }
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  process.env.BMSCORE_RUNTIME_MODE = 'local';
  process.env.BMSCORE_ALLOW_DEV_AUTH = 'true';
  process.env.DYNAMODB_ENDPOINT ??= 'http://127.0.0.1:8000';
  process.env.AWS_ACCESS_KEY_ID ??= 'local';
  process.env.AWS_SECRET_ACCESS_KEY ??= 'local';

  await ensureControlPlaneTables();

  const controlPlane = new ControlPlane(createDynamoDocumentClient(), resolveTableNames());
  const stage = process.env.BMSCORE_STAGE ?? 'dev';
  const now = new Date().toISOString();

  const keys = await loadOrCreateDevKeys();
  const issuer = new DevTokenIssuer(keys);
  const tokens: Record<string, string> = {};
  const seeded: SeededTenant[] = [];
  const previous = previousFixtures();

  for (const fixture of FIXTURES) {
    const organisationId =
      previous.find((entry) => entry.userId === fixture.userId)?.organisationId ?? newId();
    const databaseName = tenantDatabaseName(organisationId);
    const roleName = `app_${organisationId}`.slice(0, 63);
    const password = `pw_${organisationId}`;

    await ensureTenantDatabase(databaseName, roleName, password);

    const connection = {
      host: PG_HOST,
      port: PG_PORT,
      database: databaseName,
      user: roleName,
      password,
    };

    const applied = await runTenantMigrations({ connection, logger });

    // The AWS path does this inside `apps/provisioning-task`, which local development
    // never runs. Without it agents would work when deployed and fail locally with a
    // missing-relation error from inside LangGraph.
    await setupLangGraphPersistence({ connection, logger });

    const organisation: Organisation = {
      organisation_id: organisationId,
      name: fixture.organisationName,
      created_by: fixture.userId,
      created_at: now,
      updated_at: now,
    };

    const membership: Membership = {
      user_id: fixture.userId,
      organisation_id: organisationId,
      role: 'owner',
      email: fixture.email,
      created_at: now,
      updated_at: now,
    };

    const tenant: TenantRegistryEntry = {
      // Stable across re-seeds so the connection manager's cache key does not churn.
      tenant_id: organisationId,
      organisation_id: organisationId,
      aws_region: 'local',
      cluster_identifier: `local-${organisationId}`,
      cluster_arn: `local://cluster/${organisationId}`,
      writer_endpoint: `${PG_HOST}:${PG_PORT}`,
      database_name: databaseName,
      // The `local://` scheme is understood by the credentials provider, so no
      // Secrets Manager call — and no AWS account — is needed to run locally.
      runtime_secret_arn: `local://${roleName}:${password}`,
      s3_bucket: `local-${organisationId}`,
      engine_version: 'local-postgres-17',
      capacity_policy: 'standard',
      schema_version: schemaVersionFrom(applied),
      status: 'active',
      cell_id: 'local',
      created_at: now,
      updated_at: now,
    };

    await controlPlane.organisations.put(organisation);
    await controlPlane.memberships.put(membership);
    await controlPlane.tenantRegistry
      .create(tenant)
      .catch(() => controlPlane.tenantRegistry.patch(organisationId, tenant));

    tokens[fixture.userId] = await issuer.issue({
      userId: fixture.userId,
      email: fixture.email,
    });

    seeded.push({
      userId: fixture.userId,
      organisationId,
      name: fixture.organisationName,
    });

    logger.info('seeded fixture tenant', {
      organisation_id: organisationId,
      name: fixture.organisationName,
      database: databaseName,
      migrations: applied.length,
    });
  }

  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(FIXTURES_FILE, JSON.stringify({ tenants: seeded }, null, 2));

  console.log('\n─── local development fixtures ───\n');
  console.log(
    'Add these to apps/api/.env (or export them) before `pnpm --filter @bmscore/api dev`:\n',
  );
  console.log(`BMSCORE_RUNTIME_MODE=local`);
  console.log(`BMSCORE_ALLOW_DEV_AUTH=true`);
  console.log(`BMSCORE_STAGE=${stage}`);
  // 127.0.0.1 rather than localhost: on hosts that resolve localhost to ::1 first,
  // the AWS SDK can hang against DynamoDB Local, which binds IPv4 only.
  console.log(`DYNAMODB_ENDPOINT=http://127.0.0.1:8000`);
  console.log(`AWS_ACCESS_KEY_ID=local`);
  console.log(`AWS_SECRET_ACCESS_KEY=local`);
  console.log(`DEV_AUTH_PUBLIC_JWK='${JSON.stringify(keys.publicJwk)}'`);
  console.log('\nBearer tokens for the fixture users:\n');
  for (const [userId, token] of Object.entries(tokens)) {
    console.log(`# ${userId}\n${token}\n`);
  }
}

main().catch((error: unknown) => {
  logger.error('seeding failed', { error });
  process.exit(1);
});

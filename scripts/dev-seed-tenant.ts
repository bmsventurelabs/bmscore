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
import { runTenantMigrations, schemaVersionFrom } from '@bmscore/tenant-db';
import { generateDevKeyPair, DevTokenIssuer } from '@bmscore/auth';
import { createLogger, newId, tenantDatabaseName } from '@bmscore/shared';

const logger = createLogger({ service: 'dev-seed' });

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
    endpoint: process.env.DYNAMODB_ENDPOINT ?? 'http://localhost:8000',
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

  client.destroy();
}

// ---------------------------------------------------------------------------
// Postgres: one database and one login role per fixture tenant.
// ---------------------------------------------------------------------------

function quoteIdent(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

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
    await admin.query(
      `DO $$
       BEGIN
         IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) THEN
           EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L', $1, $2);
         ELSE
           EXECUTE format('ALTER ROLE %I LOGIN PASSWORD %L', $1, $2);
         END IF;
       END $$;`,
      [roleName, password],
    );

    // CREATE DATABASE cannot run inside a transaction or a DO block.
    const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [
      databaseName,
    ]);
    if (exists.rowCount === 0) {
      await admin.query(
        `CREATE DATABASE ${quoteIdent(databaseName)} OWNER ${quoteIdent(roleName)}`,
      );
      logger.info('created tenant database', { database: databaseName });
    }

    await admin.query(
      `GRANT ALL PRIVILEGES ON DATABASE ${quoteIdent(databaseName)} TO ${quoteIdent(roleName)}`,
    );
  } finally {
    await admin.end();
  }
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  process.env.BMSCORE_RUNTIME_MODE = 'local';
  process.env.BMSCORE_ALLOW_DEV_AUTH = 'true';
  process.env.DYNAMODB_ENDPOINT ??= 'http://localhost:8000';
  process.env.AWS_ACCESS_KEY_ID ??= 'local';
  process.env.AWS_SECRET_ACCESS_KEY ??= 'local';

  await ensureControlPlaneTables();

  const controlPlane = new ControlPlane(createDynamoDocumentClient(), resolveTableNames());
  const stage = process.env.BMSCORE_STAGE ?? 'dev';
  const now = new Date().toISOString();

  const keys = await generateDevKeyPair();
  const issuer = new DevTokenIssuer(keys);
  const tokens: Record<string, string> = {};

  for (const fixture of FIXTURES) {
    const organisationId = newId();
    const databaseName = tenantDatabaseName(organisationId);
    const roleName = `app_${organisationId}`.slice(0, 63);
    const password = `pw_${organisationId}`;

    await ensureTenantDatabase(databaseName, roleName, password);

    const applied = await runTenantMigrations({
      connection: {
        host: PG_HOST,
        port: PG_PORT,
        database: databaseName,
        user: roleName,
        password,
      },
      logger,
    });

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
      tenant_id: newId(),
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

    logger.info('seeded fixture tenant', {
      organisation_id: organisationId,
      name: fixture.organisationName,
      database: databaseName,
      migrations: applied.length,
    });
  }

  console.log('\n─── local development fixtures ───\n');
  console.log(
    'Add these to apps/api/.env (or export them) before `pnpm --filter @bmscore/api dev`:\n',
  );
  console.log(`BMSCORE_RUNTIME_MODE=local`);
  console.log(`BMSCORE_ALLOW_DEV_AUTH=true`);
  console.log(`BMSCORE_STAGE=${stage}`);
  console.log(`DYNAMODB_ENDPOINT=http://localhost:8000`);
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

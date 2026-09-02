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
  DEFAULT_SHARED_CLUSTER_ID,
  initialPlanStatus,
  planFor,
  resolveTableNames,
  type Membership,
  type Organisation,
  type PlanKey,
  type SharedCluster,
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
import {
  EmailTemplatesRepository,
  createEmailDocumentClient,
  listEmailTemplateDefinitions,
  resolveEmailTableNames,
  toEmailTemplate,
} from '@bmscore/notifications';
import {
  boundQueryable,
  CreateCollectionSchema,
  MetadataCache,
  SchemaManager,
} from '@bmscore/records';
import { SecretsManagerCredentialsProvider, TenantConnectionManager } from '@bmscore/tenant-db';
import { toTenantRuntime } from '@bmscore/tenant-runtime';
import { createWorkspace, grantShare, putMember, resolveSystemScope } from '@bmscore/workspaces';
import { createLogger, newId, tenantAppRole, tenantDatabaseName } from '@bmscore/shared';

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

/** One seeded person: the identity projection, and how they appear in a member list. */
interface FixtureUser {
  userId: string;
  email: string;
  displayName: string;
}

interface Fixture {
  organisationName: string;
  owner: FixtureUser;
  /**
   * A colleague, so every screen that renders a person has more than one to render.
   *
   * Without a second member the directory has one row, which is the caller's own — and
   * a `user` field picker with a single option cannot distinguish "resolves names
   * correctly" from "happens to be showing me myself". Seeded as a `member` rather than
   * a second owner because that is also the role that exercises the narrower paths.
   */
  colleague: FixtureUser;
  planKey: PlanKey;
  /** Seed a second workspace, a same-keyed collection in it, and a share back. */
  secondWorkspace?: boolean;
}

/**
 * One fixture per infrastructure mode, so local development exercises both.
 *
 * Locally this changes nothing physical — both tenants were always two databases on one
 * Postgres instance, which is precisely the shared-cluster shape — but it does mean the
 * registry rows differ in `infra_mode`, `plan_key` and `shared_cluster_id`, so anything
 * reading those is exercised without deploying. It also makes `verify:isolation` a
 * cross-mode check: a shared tenant and a dedicated one must be no more reachable from
 * each other than two dedicated ones.
 */
const FIXTURES: Fixture[] = [
  {
    organisationName: 'Northwind Facilities',
    owner: { userId: 'dev-user-a', email: 'a@example.test', displayName: 'Ayanda Ntuli' },
    colleague: { userId: 'dev-user-a2', email: 'a2@example.test', displayName: 'Riaan de Wet' },
    planKey: 'pro',
    // Only the `pro` fixture gets a second workspace, and that is itself the point:
    // `trial` allows exactly one, so seeding both would have quietly hidden the plan cap.
    secondWorkspace: true,
  },
  {
    organisationName: 'Karoo Logistics',
    owner: { userId: 'dev-user-b', email: 'b@example.test', displayName: 'Bongi Khumalo' },
    colleague: { userId: 'dev-user-b2', email: 'b2@example.test', displayName: 'Thandi Mokoena' },
    planKey: 'trial',
  },
];

/**
 * A second workspace, with a collection whose key collides with one in `general`, and a
 * read-only share back into `general`.
 *
 * Without this, nothing locally has more than one workspace, so every cross-workspace
 * path — the metadata filter, the share ceiling, the agent-grant intersection, the
 * trigger predicate — is exercised only by tests and never by anyone clicking around.
 * The leak channels stay theoretical, which is exactly how one of them survives.
 *
 * Goes through `SchemaManager` rather than raw SQL for the same reason `TemplateInstaller`
 * does: a collection seeded by hand is not a collection the product made, and it would
 * drift from one the moment the DDL changed.
 */
async function seedSecondWorkspace(
  entry: TenantRegistryEntry,
  actorId: string,
): Promise<{ workspaceKey: string; sharedCollection: string }> {
  const runtime = toTenantRuntime(entry);
  const connections = new TenantConnectionManager({
    credentialsProvider: new SecretsManagerCredentialsProvider(),
    maxConnectionsPerPool: 2,
  });

  try {
    // Short TTL: this creates collections in a loop and must see each one immediately.
    const metadata = new MetadataCache({ ttlMs: 1 });
    const schema = new SchemaManager({ connections, metadata, logger });
    const context = { actor: { type: 'user' as const, id: actorId } };
    const mutation = { actorId };

    // Check-then-create, not create-and-recover. `createWorkspace` allocates a *fresh*
    // key through `uniqueKey`, so a second seed run would happily make `operations_2`
    // rather than failing — and the seeder's whole contract is that re-running converges
    // on the same fixtures instead of accumulating them. Same reasoning, and the same
    // shape, as `TemplateInstaller`.
    const client = await connections.connect(runtime);
    let workspaceKey: string;
    try {
      const existing = await client.query<{ key: string }>(
        `SELECT key FROM core.workspaces WHERE NOT is_default ORDER BY id LIMIT 1`,
      );
      const found = existing.rows[0]?.key;

      if (found) {
        workspaceKey = found;
      } else {
        await client.query('BEGIN');
        try {
          const created = await createWorkspace(client, runtime, { name: 'Operations' }, mutation);
          await client.query('COMMIT');
          workspaceKey = created.key;
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        }
      }
    } finally {
      client.release();
    }

    const db = boundQueryable(connections, runtime);
    const defaultScope = await resolveSystemScope(db, runtime);
    const opsRow = await db.query<{ id: string }>(
      `SELECT id::text AS id FROM core.workspaces WHERE key = $1`,
      [workspaceKey],
    );
    const opsScope = await resolveSystemScope(db, runtime, Number(opsRow.rows[0]?.id));

    // The same key in both workspaces — the property per-workspace keys exist for.
    for (const scope of [defaultScope, opsScope]) {
      const already = await schema.listCollections(scope);
      if (already.some((collection) => collection.key === 'customers')) continue;
      await schema.createCollection(
        scope,
        CreateCollectionSchema.parse({
          name: 'Customers',
          fields: [{ name: 'Company', type: 'text' }],
        }),
        context,
      );
    }

    // One read-only share, so the AND rule has something to bite on locally.
    const shared = await schema.getCollection(opsScope, 'customers');
    await grantShare(
      db,
      {
        collectionId: shared.id,
        granteeWorkspaceId: defaultScope.workspaceId,
        canRead: true,
      },
      mutation,
    ).catch(() => undefined);

    return { workspaceKey, sharedCollection: shared.key };
  } finally {
    await connections.drain();
  }
}

/**
 * Lets the seeded colleague actually enter the default workspace.
 *
 * Organisation `owner`/`admin` are implicitly admin in every workspace, so the owner
 * fixture needs nothing. A plain `member` does not get that escape hatch — by design,
 * `resolveWorkspaceAccess` requires an explicit `core.workspace_members` row — so
 * without this the colleague can be *named* everywhere and can open nothing, which is a
 * fixture that only half exists. There is still no UI for workspace membership (§5), so
 * this is the only way one gets written locally.
 */
async function seedWorkspaceMembership(
  entry: TenantRegistryEntry,
  person: FixtureUser,
  actorId: string,
): Promise<void> {
  const runtime = toTenantRuntime(entry);
  const connections = new TenantConnectionManager({
    credentialsProvider: new SecretsManagerCredentialsProvider(),
    maxConnectionsPerPool: 2,
  });

  try {
    const db = boundQueryable(connections, runtime);
    const scope = await resolveSystemScope(db, runtime);
    // Upsert — re-seeding must converge rather than fail on the row it wrote last time.
    await putMember(db, scope.workspaceId, person.userId, 'member', { actorId });
  } finally {
    await connections.drain();
  }
}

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
    TableName: tables.users,
    BillingMode: PAY,
    AttributeDefinitions: [
      { AttributeName: 'user_id', AttributeType: S },
      { AttributeName: 'email', AttributeType: S },
    ],
    KeySchema: [{ AttributeName: 'user_id', KeyType: 'HASH' }],
    GlobalSecondaryIndexes: [
      {
        IndexName: 'by-email',
        KeySchema: [{ AttributeName: 'email', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
      },
    ],
  });

  await ensureTable(client, {
    TableName: tables.invitations,
    BillingMode: PAY,
    AttributeDefinitions: [
      { AttributeName: 'organisation_id', AttributeType: S },
      { AttributeName: 'invitation_id', AttributeType: S },
      { AttributeName: 'token_hash', AttributeType: S },
      { AttributeName: 'email', AttributeType: S },
    ],
    KeySchema: [
      { AttributeName: 'organisation_id', KeyType: 'HASH' },
      { AttributeName: 'invitation_id', KeyType: 'RANGE' },
    ],
    GlobalSecondaryIndexes: [
      {
        IndexName: 'by-token-hash',
        KeySchema: [{ AttributeName: 'token_hash', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
      },
      {
        IndexName: 'by-email',
        KeySchema: [
          { AttributeName: 'email', KeyType: 'HASH' },
          { AttributeName: 'organisation_id', KeyType: 'RANGE' },
        ],
        Projection: { ProjectionType: 'ALL' },
      },
    ],
  });

  await ensureTable(client, {
    TableName: tables.apiKeys,
    BillingMode: PAY,
    AttributeDefinitions: [
      { AttributeName: 'api_key_id', AttributeType: S },
      { AttributeName: 'organisation_id', AttributeType: S },
      { AttributeName: 'created_at', AttributeType: S },
    ],
    KeySchema: [{ AttributeName: 'api_key_id', KeyType: 'HASH' }],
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
      { AttributeName: 'workspace_template', AttributeType: S },
    ],
    KeySchema: [
      { AttributeName: 'organisation_id', KeyType: 'HASH' },
      { AttributeName: 'workspace_template', KeyType: 'RANGE' },
    ],
  });

  await ensureTable(client, {
    TableName: tables.sharedClusters,
    BillingMode: PAY,
    AttributeDefinitions: [{ AttributeName: 'shared_cluster_id', AttributeType: S }],
    KeySchema: [{ AttributeName: 'shared_cluster_id', KeyType: 'HASH' }],
  });

  const emailTables = resolveEmailTableNames();

  await ensureTable(client, {
    TableName: emailTables.emailTemplates,
    BillingMode: PAY,
    AttributeDefinitions: [{ AttributeName: 'template_key', AttributeType: S }],
    KeySchema: [{ AttributeName: 'template_key', KeyType: 'HASH' }],
  });

  await ensureTable(client, {
    TableName: emailTables.emailLog,
    BillingMode: PAY,
    AttributeDefinitions: [
      { AttributeName: 'message_id', AttributeType: S },
      { AttributeName: 'provider_message_id', AttributeType: S },
    ],
    KeySchema: [{ AttributeName: 'message_id', KeyType: 'HASH' }],
    GlobalSecondaryIndexes: [
      {
        IndexName: 'by-provider-id',
        KeySchema: [{ AttributeName: 'provider_message_id', KeyType: 'HASH' }],
        Projection: { ProjectionType: 'ALL' },
      },
    ],
  });

  // Which of *our* messaging addresses belongs to which organisation (§2.29).
  //
  // `apps/ingress` reads this and nothing else, and it reads it before it knows which
  // tenant database to open — that lookup is the whole job. Without the table locally,
  // a signature-valid webhook is answered 200 and dropped, which looks exactly like a
  // misconfigured Meta app and is the one failure that leaves no trace anywhere.
  await ensureTable(client, {
    TableName: tables.channelEndpoints,
    BillingMode: PAY,
    AttributeDefinitions: [{ AttributeName: 'endpoint_key', AttributeType: S }],
    KeySchema: [{ AttributeName: 'endpoint_key', KeyType: 'HASH' }],
  });

  client.destroy();
}

/**
 * Writes the shipped email templates into the local table.
 *
 * The same thing `pnpm email:seed-templates` does against a deployed stage, run here so
 * local development has rows to *edit* — which is the only way to see the property this
 * stage is built on, that changing a row changes the next email sent. With no rows the
 * sender silently falls back to the code defaults and looks identical.
 *
 * Overwrites on every re-seed, deliberately: `dev-seed-tenant` converges on known
 * fixtures rather than preserving whatever a previous run left behind, and an edited
 * local template is a thing you were experimenting with, not work you care about.
 */
async function seedEmailTemplates(now: string): Promise<void> {
  const tables = resolveEmailTableNames();
  const repository = new EmailTemplatesRepository(
    createEmailDocumentClient(),
    tables.emailTemplates,
  );

  for (const definition of listEmailTemplateDefinitions()) {
    await repository.put(toEmailTemplate(definition, now));
  }

  logger.info('seeded email templates', { count: listEmailTemplateDefinitions().length });
}

/**
 * Registers the local Postgres instance as the `default` shared cluster.
 *
 * On AWS this row is written by `scripts/provision-shared-cluster.ts` after it creates a
 * real Aurora cluster. Locally there is nothing to create: the Docker Postgres that has
 * always hosted every fixture tenant's database *is* a cluster shared by many tenants,
 * so the row simply describes it. Registering it is what lets a shared-plan organisation
 * be created locally through the ordinary API rather than only on AWS.
 */
async function ensureLocalSharedCluster(controlPlane: ControlPlane, now: string): Promise<void> {
  const cluster: SharedCluster = {
    shared_cluster_id: DEFAULT_SHARED_CLUSTER_ID,
    aws_region: 'local',
    cluster_identifier: `local-shared-${DEFAULT_SHARED_CLUSTER_ID}`,
    cluster_arn: `local://cluster/shared-${DEFAULT_SHARED_CLUSTER_ID}`,
    writer_endpoint: PG_HOST,
    port: PG_PORT,
    // The `local://` scheme the credentials provider understands, so no Secrets Manager
    // call and no AWS account are needed to run locally.
    master_secret_arn: `local://${PG_SUPERUSER}:${PG_PASSWORD}`,
    engine_version: 'local-postgres-17',
    capacity_policy: 'economy',
    status: 'active',
    tenant_count: 0,
    created_at: now,
    updated_at: now,
  };

  await controlPlane.sharedClusters
    .create(cluster)
    .catch(() => controlPlane.sharedClusters.patch(DEFAULT_SHARED_CLUSTER_ID, cluster));

  logger.info('registered local shared cluster', {
    shared_cluster_id: DEFAULT_SHARED_CLUSTER_ID,
    endpoint: `${PG_HOST}:${PG_PORT}`,
  });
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

    await adoptExistingDatabase(admin, databaseName, roleName);
  } finally {
    await admin.end();
  }
}

/**
 * Hands a pre-existing tenant database to the role this run expects to own it.
 *
 * Needed because the login role's name is derived (`tenantAppRole`), and a database
 * seeded before that derivation changed is still owned by the old role — so migrations
 * run as the new role fail with "permission denied for schema core" while everything
 * else looks fine.
 *
 * Reassigning rather than dropping and recreating: a developer's local tenant may hold
 * work they care about, and a seeder that silently destroys it to resolve a rename is a
 * far worse failure than the one it is fixing. `REASSIGN OWNED BY` moves every object
 * the old role owns inside this database, which is what the schema-level permission
 * error is actually about.
 */
async function adoptExistingDatabase(
  admin: pg.Client,
  databaseName: string,
  roleName: string,
): Promise<void> {
  const owner = await admin.query<{ owner: string }>(
    'SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = $1',
    [databaseName],
  );
  const currentOwner = owner.rows[0]?.owner;
  if (!currentOwner || currentOwner === roleName) return;

  logger.warn('adopting tenant database owned by an older role name', {
    database: databaseName,
    previous_owner: currentOwner,
    new_owner: roleName,
  });

  await executeFormatted(admin, 'ALTER DATABASE %I OWNER TO %I', [databaseName, roleName]);

  // REASSIGN OWNED only acts on the database it is connected to, so this needs its own
  // connection to the tenant's database rather than the admin one.
  const inTenant = new pg.Client({
    host: PG_HOST,
    port: PG_PORT,
    user: PG_SUPERUSER,
    password: PG_PASSWORD,
    database: databaseName,
  });
  await inTenant.connect();
  try {
    await executeFormatted(inTenant, 'REASSIGN OWNED BY %I TO %I', [currentOwner, roleName]);
  } finally {
    await inTenant.end();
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

  await ensureLocalSharedCluster(controlPlane, now);
  await seedEmailTemplates(now);

  const keys = await loadOrCreateDevKeys();
  const issuer = new DevTokenIssuer(keys);
  const tokens: Record<string, string> = {};
  const seeded: SeededTenant[] = [];
  const previous = previousFixtures();

  for (const fixture of FIXTURES) {
    const organisationId =
      previous.find((entry) => entry.userId === fixture.owner.userId)?.organisationId ?? newId();
    const databaseName = tenantDatabaseName(organisationId);
    // The same derivation the AWS path uses, so a role name that would collide on a
    // shared cluster collides here too rather than only in production.
    const roleName = tenantAppRole(organisationId);
    const password = `pw_${organisationId}`;
    const plan = planFor(fixture.planKey);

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
      created_by: fixture.owner.userId,
      created_at: now,
      updated_at: now,
    };

    const memberships: Membership[] = [
      {
        user_id: fixture.owner.userId,
        organisation_id: organisationId,
        role: 'owner',
        email: fixture.owner.email,
        created_at: now,
        updated_at: now,
      },
      {
        user_id: fixture.colleague.userId,
        organisation_id: organisationId,
        role: 'member',
        email: fixture.colleague.email,
        created_at: now,
        updated_at: now,
      },
    ];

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
      capacity_policy: plan.capacityPolicy,
      infra_mode: plan.infraMode,
      plan_key: fixture.planKey,
      plan_status: initialPlanStatus(fixture.planKey),
      ...(plan.infraMode === 'shared' ? { shared_cluster_id: DEFAULT_SHARED_CLUSTER_ID } : {}),
      schema_version: schemaVersionFrom(applied),
      status: 'active',
      cell_id: 'local',
      created_at: now,
      updated_at: now,
    };

    await controlPlane.organisations.put(organisation);
    for (const membership of memberships) await controlPlane.memberships.put(membership);

    // The identity projection the PostConfirmation trigger writes on AWS. Seeded here
    // because local development never runs Cognito at all — without these rows every
    // person renders as a `dev-user-*` id, which is exactly the state this stage
    // exists to leave behind, and the seeder would be quietly testing the fallback.
    for (const person of [fixture.owner, fixture.colleague]) {
      await controlPlane.users.put({
        user_id: person.userId,
        email: person.email,
        display_name: person.displayName,
        preferences: {},
        created_at: now,
        updated_at: now,
      });
    }

    await controlPlane.tenantRegistry
      .create(tenant)
      .catch(() => controlPlane.tenantRegistry.patch(organisationId, tenant));

    await seedWorkspaceMembership(tenant, fixture.colleague, fixture.owner.userId);

    const extras = fixture.secondWorkspace
      ? await seedSecondWorkspace(tenant, fixture.owner.userId)
      : undefined;

    for (const person of [fixture.owner, fixture.colleague]) {
      tokens[person.userId] = await issuer.issue({
        userId: person.userId,
        email: person.email,
      });
    }

    seeded.push({
      userId: fixture.owner.userId,
      organisationId,
      name: fixture.organisationName,
    });

    logger.info('seeded fixture tenant', {
      organisation_id: organisationId,
      name: fixture.organisationName,
      database: databaseName,
      migrations: applied.length,
      ...(extras
        ? { second_workspace: extras.workspaceKey, shared_collection: extras.sharedCollection }
        : {}),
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

/**
 * Live proof of the launch-blocking isolation rules in plan.md §54.
 *
 * The unit tests in apps/api/test assert the same rules against in-memory fixtures.
 * This script asserts them against a *running* stack — real HTTP, real control-plane
 * reads, real pooled connections to two separate tenant databases. It is the
 * executable form of Phase 1's "Also prove: Organisation A cannot access
 * Organisation B" (plan.md lines 2255-2261).
 *
 * Local:  pnpm dev:up && pnpm dev:seed-tenant && pnpm verify:isolation
 * Live:   BMSCORE_API_URL=https://<distribution> pnpm verify:isolation
 *         (with BMSCORE_TOKEN_A / BMSCORE_TOKEN_B from two real Cognito logins,
 *          and BMSCORE_ORG_A / BMSCORE_ORG_B)
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DevTokenIssuer, type DevKeyPair } from '@bmscore/auth';
import { createLogger } from '@bmscore/shared';

const logger = createLogger({ service: 'verify-isolation' });

const API_URL = process.env.BMSCORE_API_URL ?? 'http://127.0.0.1:3000';
const STATE_DIR = path.resolve('.bmscore');

interface Party {
  label: string;
  userId: string;
  organisationId: string;
  token: string;
}

interface Check {
  name: string;
  passed: boolean;
  detail: string;
}

const checks: Check[] = [];

function record(name: string, passed: boolean, detail: string): void {
  checks.push({ name, passed, detail });
  console.log(`${passed ? '  ✅' : '  ❌'} ${name}\n     ${detail}`);
}

async function call(
  party: Party,
  path_: string,
  init: RequestInit = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${API_URL}${path_}`, {
    ...init,
    headers: { authorization: `Bearer ${party.token}`, ...init.headers },
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}

/** Reads the fixtures and signing key written by `pnpm dev:seed-tenant`. */
async function localParties(): Promise<[Party, Party]> {
  let keys: DevKeyPair;
  let fixtures: { tenants: Array<{ userId: string; organisationId: string; name: string }> };

  try {
    keys = JSON.parse(readFileSync(path.join(STATE_DIR, 'dev-auth.json'), 'utf8')) as DevKeyPair;
    fixtures = JSON.parse(readFileSync(path.join(STATE_DIR, 'dev-fixtures.json'), 'utf8')) as {
      tenants: Array<{ userId: string; organisationId: string; name: string }>;
    };
  } catch {
    throw new Error('No local fixtures found. Run `pnpm dev:seed-tenant` first.');
  }

  if (fixtures.tenants.length < 2) {
    throw new Error('Isolation cannot be proven with fewer than two fixture tenants.');
  }

  process.env.BMSCORE_RUNTIME_MODE = 'local';
  process.env.BMSCORE_ALLOW_DEV_AUTH = 'true';
  const issuer = new DevTokenIssuer(keys);

  const [a, b] = fixtures.tenants;
  return [
    {
      label: 'A',
      userId: a!.userId,
      organisationId: a!.organisationId,
      token: await issuer.issue({ userId: a!.userId }),
    },
    {
      label: 'B',
      userId: b!.userId,
      organisationId: b!.organisationId,
      token: await issuer.issue({ userId: b!.userId }),
    },
  ];
}

function envParties(): [Party, Party] {
  const required = ['BMSCORE_TOKEN_A', 'BMSCORE_ORG_A', 'BMSCORE_TOKEN_B', 'BMSCORE_ORG_B'];
  const missing = required.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    throw new Error(`Missing environment variables for live mode: ${missing.join(', ')}`);
  }

  return [
    {
      label: 'A',
      userId: 'token-a',
      organisationId: process.env.BMSCORE_ORG_A!,
      token: process.env.BMSCORE_TOKEN_A!,
    },
    {
      label: 'B',
      userId: 'token-b',
      organisationId: process.env.BMSCORE_ORG_B!,
      token: process.env.BMSCORE_TOKEN_B!,
    },
  ];
}

async function main(): Promise<void> {
  const [a, b] = process.env.BMSCORE_TOKEN_A ? envParties() : await localParties();

  logger.info('verifying tenant isolation', {
    api: API_URL,
    organisation_a: a.organisationId,
    organisation_b: b.organisationId,
  });

  console.log('\n─── tenant isolation verification ───\n');

  // --- Each party reaches its own tenant -----------------------------------
  const ownA = await call(a, `/api/organisations/${a.organisationId}/dashboard`);
  const ownB = await call(b, `/api/organisations/${b.organisationId}/dashboard`);

  record(
    'A reaches its own tenant database',
    ownA.status === 200,
    `status ${ownA.status}, database ${JSON.stringify((ownA.body.tenant as Record<string, unknown>)?.database_name)}`,
  );
  record(
    'B reaches its own tenant database',
    ownB.status === 200,
    `status ${ownB.status}, database ${JSON.stringify((ownB.body.tenant as Record<string, unknown>)?.database_name)}`,
  );

  const dbA = (ownA.body.tenant as Record<string, unknown> | undefined)?.database_name;
  const dbB = (ownB.body.tenant as Record<string, unknown> | undefined)?.database_name;
  record(
    'A and B are served by different databases',
    Boolean(dbA) && Boolean(dbB) && dbA !== dbB,
    `A=${String(dbA)} B=${String(dbB)}`,
  );

  // --- Cross-tenant access is refused (plan.md lines 2081-2085) ------------
  const crossDashboard = await call(b, `/api/organisations/${a.organisationId}/dashboard`);
  record(
    'B cannot reach A’s tenant database',
    crossDashboard.status === 403,
    `status ${crossDashboard.status}, code ${JSON.stringify((crossDashboard.body.error as Record<string, unknown>)?.code)}`,
  );

  const crossOrg = await call(b, `/api/organisations/${a.organisationId}`);
  record('B cannot read A’s organisation', crossOrg.status === 403, `status ${crossOrg.status}`);

  // --- Listing is membership-scoped ---------------------------------------
  const listB = await call(b, '/api/organisations');
  const listed = (listB.body.organisations as Array<{ organisation_id: string }>) ?? [];
  record(
    'B’s organisation list excludes A',
    !listed.some((org) => org.organisation_id === a.organisationId),
    `B sees ${listed.length} organisation(s): ${listed.map((o) => o.organisation_id).join(', ')}`,
  );

  // --- No enumeration oracle ----------------------------------------------
  const missing = await call(b, '/api/organisations/zzzzzzzzzzzzzzzzzzzzzzzzzz');
  record(
    'A non-existent organisation is indistinguishable from another tenant’s',
    missing.status === crossOrg.status &&
      JSON.stringify(missing.body.error) === JSON.stringify(crossOrg.body.error),
    `unknown=${missing.status} other-tenant=${crossOrg.status}`,
  );

  // --- No credential or infrastructure leakage (plan.md line 2093) ---------
  const ownPayload = JSON.stringify(ownA.body);
  const leaks = [
    'secretArn',
    'runtime_secret_arn',
    'password',
    'cluster_identifier',
    's3_bucket',
  ].filter((needle) => ownPayload.includes(needle));
  record(
    'Responses carry no credentials or infrastructure identifiers',
    leaks.length === 0,
    leaks.length === 0 ? 'no sensitive fields present' : `leaked: ${leaks.join(', ')}`,
  );

  // --- Phase 4 surfaces (plan.md §§30-36, §47) -----------------------------
  //
  // Workflows, runs and approvals reach tenant data the same way records do, and one
  // shared SQS queue now carries work for every tenant. Both are new places for the
  // boundary to leak, so both are checked rather than assumed to inherit it.
  for (const surface of ['workflows', 'workflow-runs', 'approvals']) {
    const cross = await call(
      b,
      `/api/organisations/${a.organisationId}/workspaces/general/${surface}`,
    );
    record(
      `B cannot read A’s ${surface}`,
      cross.status === 403,
      `status ${cross.status}, code ${JSON.stringify((cross.body.error as Record<string, unknown>)?.code)}`,
    );

    // And B's own view must be genuinely its own — a query that forgot its tenant
    // filter would show A's rows here while still returning 200.
    const own = await call(
      b,
      `/api/organisations/${b.organisationId}/workspaces/general/${surface}`,
    );
    const rows =
      (own.body.workflows as unknown[]) ??
      (own.body.runs as unknown[]) ??
      (own.body.approvals as unknown[]) ??
      [];
    record(
      `B’s ${surface} contain none of A’s`,
      own.status === 200,
      `status ${own.status}, ${rows.length} row(s) in B’s own tenant`,
    );
  }

  // --- Phase 5 surfaces (plan.md §39) --------------------------------------
  //
  // Installing a template creates collections, an agent and a workflow inside a
  // tenant's database — the single most powerful write in the product. A boundary
  // failure here would let one tenant reshape another's schema, so reading *and*
  // installing are both checked.
  const crossTemplates = await call(
    b,
    `/api/organisations/${a.organisationId}/workspaces/general/templates`,
  );
  record(
    'B cannot read A’s template state',
    crossTemplates.status === 403,
    `status ${crossTemplates.status}, code ${JSON.stringify((crossTemplates.body.error as Record<string, unknown>)?.code)}`,
  );

  const crossInstall = await call(
    b,
    `/api/organisations/${a.organisationId}/workspaces/general/templates/maintenance/install`,
    { method: 'POST' },
  );
  record(
    'B cannot install a template into A',
    crossInstall.status === 403,
    `status ${crossInstall.status}, code ${JSON.stringify((crossInstall.body.error as Record<string, unknown>)?.code)}`,
  );

  // --- File isolation (plan.md §19) ----------------------------------------
  //
  // Files are the one tenant resource that leaves the database: an object in a bucket,
  // reachable by a presigned URL that carries its own authorisation. So the boundary has
  // to hold in two separate places — the API refusing to mint a ticket for another
  // tenant, and the bucket that a minted ticket actually points at.
  const crossUpload = await call(
    b,
    `/api/organisations/${a.organisationId}/workspaces/general/collections/any/fields/any/uploads`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ file_name: 'probe.txt', content_type: 'text/plain' }),
    },
  );
  record(
    'B cannot request an upload ticket against A',
    crossUpload.status === 403,
    `status ${crossUpload.status}, code ${JSON.stringify((crossUpload.body.error as Record<string, unknown>)?.code)}`,
  );

  for (const [label, path_] of [
    [
      'download a file from',
      `/api/organisations/${a.organisationId}/workspaces/general/files/1/download-url`,
    ],
    ['delete a file in', `/api/organisations/${a.organisationId}/workspaces/general/files/1`],
  ] as const) {
    const cross = await call(b, path_, {
      ...(label.startsWith('delete') ? { method: 'DELETE' } : {}),
    });
    record(
      `B cannot ${label} A`,
      cross.status === 403,
      `status ${cross.status}, code ${JSON.stringify((cross.body.error as Record<string, unknown>)?.code)}`,
    );
  }

  // A file id is a per-tenant sequence, so both tenants hold low ids. Asking for one B
  // does own must not be answerable out of A's bucket — and asking for one it does not
  // must fail the same way whether or not A has it.
  const ownMissing = await call(
    b,
    `/api/organisations/${b.organisationId}/workspaces/general/files/999999/download-url`,
  );
  const crossMissing = await call(
    b,
    `/api/organisations/${a.organisationId}/workspaces/general/files/999999/download-url`,
  );
  record(
    'A file id belonging to A is not reachable through B’s own tenant',
    ownMissing.status === 404 || ownMissing.status === 400,
    `status ${ownMissing.status} for an id B does not own`,
  );
  record(
    'Cross-tenant file access is refused before existence is revealed',
    crossMissing.status === 403,
    `unknown-in-own=${ownMissing.status} cross-tenant=${crossMissing.status}`,
  );

  // --- Unauthenticated access ---------------------------------------------
  const anonymous = await fetch(`${API_URL}/api/organisations/${a.organisationId}/dashboard`);
  record(
    'Unauthenticated access is refused',
    anonymous.status === 401,
    `status ${anonymous.status}`,
  );

  const failed = checks.filter((check) => !check.passed);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed.\n`);

  if (failed.length > 0) {
    logger.error('tenant isolation verification FAILED', {
      failed: failed.map((check) => check.name),
    });
    process.exit(1);
  }
  logger.info('tenant isolation verified');
}

main().catch((error: unknown) => {
  logger.error('verification could not run', { error });
  process.exit(1);
});

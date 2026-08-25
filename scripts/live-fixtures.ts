/**
 * Creates the Cognito users and organisations the live verification scripts need.
 *
 * `verify:isolation` and `verify:cognito` both want real access tokens for two separate
 * tenants, and the README's instructions for live mode assume an operator has two
 * sessions already. Producing them by hand is fiddly and unrepeatable, so this does it:
 * two confirmed users, each owning one organisation, with their tokens written where the
 * other scripts can read them.
 *
 * The users are admin-created and given a permanent password directly, skipping the
 * email confirmation the ordinary sign-up flow requires — Cognito's built-in sender is
 * rate-limited and there is no inbox to read a code from. Passwords are random and never
 * leave this machine; only the resulting access tokens are written out, and
 * `.bmscore/` is already ignored.
 *
 *   BMSCORE_API_URL=https://<distribution> BMSCORE_STAGE=dev pnpm fixtures:live
 *
 * Re-running reuses the users it made last time, so tokens can be refreshed cheaply
 * once they expire (Cognito access tokens last an hour).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createLogger } from '@bmscore/shared';
import { ensureUser, resolvePool } from './lib/cognito-fixtures.js';

const logger = createLogger({ service: 'live-fixtures' });

const API_URL = process.env.BMSCORE_API_URL;
const STATE_DIR = path.resolve('.bmscore');

export interface LiveParty {
  label: string;
  email: string;
  userId: string;
  organisationId: string;
  accessToken: string;
  idToken: string;
  planKey: 'trial' | 'pro';
}

/** Creates the party's organisation, or reuses the one it already owns. */
async function ensureOrganisation(
  accessToken: string,
  name: string,
  planKey: 'trial' | 'pro',
): Promise<string> {
  if (!API_URL) throw new Error('Set BMSCORE_API_URL to the deployed distribution.');

  const existing = await fetch(`${API_URL}/api/organisations`, {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  if (existing.ok) {
    const body = (await existing.json()) as {
      organisations?: { organisation_id: string; tenant_status?: string }[];
    };
    // Reuse only a tenant that can actually serve a request. A `failed` or stranded
    // `provisioning` tenant would make every check downstream return 409, which reads
    // as an isolation failure and is not one — that is exactly how the unreachable
    // shared cluster first showed up.
    const usable = body.organisations?.find((org) => org.tenant_status === 'active');
    if (usable) return usable.organisation_id;

    const unusable = body.organisations ?? [];
    if (unusable.length > 0) {
      logger.warn('existing organisations are not usable; creating another', {
        states: unusable.map((org) => `${org.organisation_id}=${org.tenant_status ?? '?'}`),
      });
    }
  } else if (existing.status === 401) {
    throw new Error('The API refused a freshly minted token — check COGNITO_CLIENT_ID matches.');
  }

  const created = await fetch(`${API_URL}/api/organisations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
    // `trial` places the tenant on the shared cluster, which costs nothing beyond the
    // cluster already running. `pro` builds a dedicated one — needed exactly once, so
    // the load test can measure both tenancy modes rather than assume they behave
    // alike. Deliberately not `enterprise`: that policy has a 2 ACU floor and cannot
    // pause, so it bills ~$47/week to sit idle. Its curve is derived from `standard`.
    body: JSON.stringify({
      name: `${name} ${new Date().toISOString().slice(11, 19)}`,
      planKey,
    }),
  });

  if (!created.ok) {
    throw new Error(`Creating "${name}" failed: ${created.status} ${await created.text()}`);
  }
  const body = (await created.json()) as { organisation: { organisation_id: string } };
  return body.organisation.organisation_id;
}

async function main(): Promise<void> {
  const { userPoolId, clientId } = await resolvePool();

  const parties: LiveParty[] = [];
  // A and B are two shared tenants on one cluster — what `verify:isolation` needs, and
  // the placement most tenants will actually have. D is dedicated, so the load test can
  // compare the two modes instead of assuming they scale alike.
  const wanted = [
    // The shared pair is what `verify:isolation` needs, but it is only free while a
    // shared cluster is already running — bootstrapping one costs ten minutes and an
    // idling Aurora instance. `verify:restore` needs neither of them, so it can opt out.
    ...(process.env.BMSCORE_FIXTURE_SHARED === 'false'
      ? ([] as const)
      : ([
          ['A', 'Northwind Verification', 'trial'],
          ['B', 'Karoo Verification', 'trial'],
        ] as const)),
    ...(process.env.BMSCORE_FIXTURE_DEDICATED === 'true'
      ? ([['D', 'Dedicated Load Fixture', 'pro']] as const)
      : []),
  ] as const;

  for (const [label, name, planKey] of wanted) {
    const email = `bmscore-verify-${label.toLowerCase()}@example.invalid`;
    const { accessToken, idToken, userId } = await ensureUser(userPoolId, clientId, email);
    const organisationId = await ensureOrganisation(accessToken, name, planKey);
    parties.push({ label, email, userId, organisationId, accessToken, idToken, planKey });
    logger.info('fixture ready', { label, email, organisation_id: organisationId, plan: planKey });
  }

  mkdirSync(STATE_DIR, { recursive: true });
  const file = path.join(STATE_DIR, 'live-fixtures.json');
  writeFileSync(
    file,
    `${JSON.stringify({ apiUrl: API_URL, userPoolId, clientId, parties }, null, 2)}\n`,
  );

  console.log(`\nWrote ${file}\n`);
  const [a, b] = parties;
  if (a && b) {
    console.log('Export these for the verification scripts:\n');
    console.log(`export BMSCORE_API_URL='${API_URL ?? ''}'`);
    console.log(`export BMSCORE_TOKEN_A='${a.accessToken}'`);
    console.log(`export BMSCORE_ORG_A='${a.organisationId}'`);
    console.log(`export BMSCORE_ID_TOKEN_A='${a.idToken}'`);
    console.log(`export BMSCORE_TOKEN_B='${b.accessToken}'`);
    console.log(`export BMSCORE_ORG_B='${b.organisationId}'\n`);
  }
}

main().catch((error: unknown) => {
  logger.error('could not build live fixtures', { error });
  process.exit(1);
});

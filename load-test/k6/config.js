/**
 * Shared setup for the k6 scenarios (plan.md Phase 6, "Load test using operations").
 *
 * plan.md is specific about the unit: load is measured in *operations* — records read
 * and written per second, workflow events per minute — not in employee counts. A number
 * like "500 employees" says nothing without knowing what they do; "40 record writes a
 * second" sizes a database.
 *
 * Every scenario reads the fixtures `pnpm fixtures:live` wrote, so the tokens and
 * organisations are real ones created through the ordinary API. k6 cannot mint a Cognito
 * session itself, and a load test against a fake identity would skip the authoriser —
 * which is a per-request JWKS verification and therefore part of what is being measured.
 */
import http from 'k6/http';
import { check } from 'k6';

const fixtures = JSON.parse(open('../../.bmscore/live-fixtures.json'));

export const BASE = __ENV.K6_API_URL || fixtures.apiUrl;

if (!BASE) {
  throw new Error('Set K6_API_URL, or re-run `pnpm fixtures:live` with BMSCORE_API_URL set.');
}

/** Every fixture party, in the order the seeder created them. */
export const PARTIES = fixtures.parties;

/** The shared-cluster tenants — the placement most tenants will actually have. */
export const SHARED = PARTIES.filter((p) => p.planKey === 'trial');

/** The dedicated tenant, when one was seeded. */
export const DEDICATED = PARTIES.filter((p) => p.planKey === 'pro');

/**
 * Picks a party for this virtual user.
 *
 * Round-robin by VU id rather than random, so a given VU stays on one tenant for the
 * whole run. Tenant resolution caches a connection pool per tenant, and a VU that hopped
 * between tenants every iteration would measure pool churn rather than steady-state
 * throughput — which is not what any real user does.
 */
export function partyFor(vu, pool = SHARED) {
  return pool[(vu - 1) % pool.length];
}

export function authHeaders(party) {
  return {
    headers: {
      authorization: `Bearer ${party.accessToken}`,
      'content-type': 'application/json',
    },
  };
}

export function org(party, path) {
  return `${BASE}/api/organisations/${party.organisationId}${path}`;
}

/**
 * Records a response against a named operation.
 *
 * 401 is called out separately from other failures: Cognito access tokens last an hour,
 * and a run that quietly turned into "measuring how fast the API rejects expired tokens"
 * would otherwise look like excellent throughput.
 */
export function expectOk(response, name) {
  if (response.status === 401) {
    throw new Error(
      `${name}: 401. The fixture tokens have expired — re-run \`pnpm fixtures:live\`.`,
    );
  }
  return check(response, {
    [`${name}: 2xx`]: (r) => r.status >= 200 && r.status < 300,
  });
}

/** Thresholds every scenario shares, so a run that degrades badly fails rather than reports. */
export const COMMON_THRESHOLDS = {
  http_req_failed: ['rate<0.01'],
  checks: ['rate>0.99'],
};

export { http };

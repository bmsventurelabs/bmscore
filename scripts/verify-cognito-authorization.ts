/**
 * Live proof that the API's authentication boundary holds (plan.md §8, Phase 6 "Cognito
 * authorization").
 *
 * `packages/auth` unit-tests the verifier's own logic, and `verify:isolation` proves that
 * one *authenticated* tenant cannot reach another's data. Neither asks the question this
 * script asks: what happens to a caller who is not authenticated, or who presents a token
 * that is real but wrong? That is a property of a deployed Cognito user pool, its JWKS
 * and the API in front of it, so it cannot be answered locally — `aws-jwt-verify` against
 * the dev JWT shim is not the same code path as `aws-jwt-verify` against Cognito.
 *
 * Two things are checked, and the second matters as much as the first:
 *
 *   - every malformed, tampered, misused or absent token is refused with 401;
 *   - every refusal looks *identical*. The verifier deliberately discards the library's
 *     reason before it reaches the caller, because distinguishing "expired" from
 *     "wrong audience" from "bad signature" is free reconnaissance for anyone probing.
 *     A test that only asserted 401 would not notice that leak returning.
 *
 * Usage, against a deployed stack:
 *
 *   BMSCORE_API_URL=https://<distribution> \
 *   BMSCORE_TOKEN_A=<access token> BMSCORE_ORG_A=<organisation id> \
 *   pnpm verify:cognito
 *
 * Supply `BMSCORE_ID_TOKEN_A` as well to include the access-versus-id check, and
 * `BMSCORE_TOKEN_MEMBER` (a member of the same organisation, not an owner or admin) to
 * include the role-boundary checks. Both are skipped, loudly, when absent.
 */
import { createLogger } from '@bmscore/shared';

const logger = createLogger({ service: 'verify-cognito' });

const API_URL = process.env.BMSCORE_API_URL ?? 'http://127.0.0.1:3000';

interface Check {
  name: string;
  passed: boolean;
  detail: string;
}

const checks: Check[] = [];
const skipped: string[] = [];

function record(name: string, passed: boolean, detail: string): void {
  checks.push({ name, passed, detail });
  console.log(`${passed ? '  ✅' : '  ❌'} ${name}\n     ${detail}`);
}

function skip(name: string, why: string): void {
  skipped.push(name);
  console.log(`  ⏭️  ${name}\n     skipped — ${why}`);
}

interface Response {
  status: number;
  body: string;
}

async function get(path: string, token?: string): Promise<Response> {
  const response = await fetch(`${API_URL}${path}`, {
    headers: token ? { authorization: token } : {},
  });
  return { status: response.status, body: await response.text() };
}

/**
 * Flips one character in the middle of the signature segment.
 *
 * The header and payload are left byte-identical, so the token still parses, still names
 * the right pool and still claims the right user — only the signature no longer verifies.
 * This is the forgery that a check of the *claims* alone would wave through.
 *
 * Deliberately not the *last* character, which is the obvious choice and a broken one: a
 * 2048-bit RSA signature is 342 base64url characters, and 342 x 6 = 2052, so the final
 * character's low four bits are padding that every decoder discards. Flipping it yields
 * a different string that decodes to identical bytes — a "tampered" token that is not
 * tampered at all, and an API that correctly accepts it looks like an API with no
 * signature checking.
 */
function tamperSignature(token: string): string {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('BMSCORE_TOKEN_A is not a JWT');
  const signature = parts[2]!;
  const at = Math.floor(signature.length / 2);
  const replacement = signature[at] === 'A' ? 'B' : 'A';
  return `${parts[0]!}.${parts[1]!}.${signature.slice(0, at)}${replacement}${signature.slice(at + 1)}`;
}

/** Re-signs nothing; swaps the payload for one naming a different subject. */
function forgeSubject(token: string): string {
  const parts = token.split('.');
  const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<
    string,
    unknown
  >;
  payload.sub = 'attacker-chosen-subject';
  const forged = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${parts[0]!}.${forged}.${parts[2]!}`;
}

async function main(): Promise<void> {
  const token = process.env.BMSCORE_TOKEN_A;
  const organisationId = process.env.BMSCORE_ORG_A;

  if (!token || !organisationId) {
    throw new Error(
      'Set BMSCORE_TOKEN_A (a Cognito access token) and BMSCORE_ORG_A (its organisation id).\n' +
        'This script proves a deployed pool refuses bad tokens; it has nothing to prove without a good one.',
    );
  }

  // Every authentication probe below runs against a route that needs a valid token and
  // nothing else. `/dashboard` would have been the obvious choice and is the wrong one:
  // it resolves a tenant, so a tenant that is merely provisioning answers 409 and the
  // control check fails for a reason that has nothing to do with authentication.
  const path = '/api/organisations';
  logger.info('verifying Cognito authorization', { api: API_URL, organisation: organisationId });

  console.log('\n─── Cognito authorization verification ───\n');

  // --- The control: a real token must work ---------------------------------
  //
  // Without this every check below would pass against a completely broken API that
  // refused everything, which is the classic way an authentication test suite lies.
  const valid = await get(path, `Bearer ${token}`);
  record(
    'A valid access token is accepted',
    valid.status === 200,
    `status ${valid.status}${valid.status === 200 ? '' : ` — body ${valid.body.slice(0, 200)}`}`,
  );

  if (valid.status !== 200) {
    throw new Error('BMSCORE_TOKEN_A was refused; the rest of this run would be meaningless.');
  }

  // --- Rejections ----------------------------------------------------------
  //
  // `carriesToken` marks the probes that actually presented a bearer token. Only those
  // are compared for a uniform body: telling a caller "you sent no Authorization header"
  // reveals nothing it does not already know, whereas telling it *why* its token failed
  // — expired, wrong audience, bad signature — is free reconnaissance.
  const rejections: { name: string; header?: string; carriesToken?: boolean }[] = [
    { name: 'No Authorization header at all' },
    { name: 'An empty Authorization header', header: '' },
    { name: 'A bare token with no Bearer scheme', header: token },
    { name: 'A Bearer scheme with no token', header: 'Bearer ' },
    { name: 'A non-Bearer scheme', header: `Basic ${Buffer.from('a:b').toString('base64')}` },
    { name: 'A token that is not a JWT', header: 'Bearer not-a-jwt', carriesToken: true },
    {
      name: 'A JWT with a tampered signature',
      header: `Bearer ${tamperSignature(token)}`,
      carriesToken: true,
    },
    {
      name: 'A JWT whose subject was swapped',
      header: `Bearer ${forgeSubject(token)}`,
      carriesToken: true,
    },
    {
      name: 'A syntactically valid JWT signed by nobody',
      header:
        'Bearer eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.' +
        `${Buffer.from(JSON.stringify({ sub: 'nobody', token_use: 'access' })).toString('base64url')}.`,
      carriesToken: true,
    },
  ];

  const bodies = new Map<string, string>();

  for (const { name, header, carriesToken } of rejections) {
    const response = await get(path, header);
    record(name, response.status === 401, `status ${response.status}`);
    if (response.status === 401 && carriesToken) bodies.set(name, response.body);
  }

  if (process.env.BMSCORE_ID_TOKEN_A) {
    // Access tokens carry scopes and are the right thing to authorise an API call with;
    // id tokens are meant for the client. Accepting an id token would mean a token
    // leaked to the browser could be replayed against the API.
    const idToken = await get(path, `Bearer ${process.env.BMSCORE_ID_TOKEN_A}`);
    record(
      'An id token is refused where an access token is required',
      idToken.status === 401,
      `status ${idToken.status}`,
    );
    if (idToken.status === 401) bodies.set('id token', idToken.body);
  } else {
    skip('An id token is refused where an access token is required', 'set BMSCORE_ID_TOKEN_A');
  }

  // --- No reconnaissance oracle --------------------------------------------
  const distinct = new Set(bodies.values());
  record(
    'Every rejected token is refused identically, revealing nothing about why',
    distinct.size <= 1,
    distinct.size <= 1
      ? `${String(bodies.size)} refusals, 1 distinct body: ${[...distinct][0]?.slice(0, 120) ?? ''}`
      : `${String(distinct.size)} distinct bodies:\n       ${[...distinct].map((b) => b.slice(0, 100)).join('\n       ')}`,
  );

  // --- Role boundaries (plan.md §8: owner, admin, member) -------------------
  const memberToken = process.env.BMSCORE_TOKEN_MEMBER;
  if (memberToken) {
    const read = await get(path, `Bearer ${memberToken}`);
    record(
      'An ordinary member can read its own organisation',
      read.status === 200,
      `status ${read.status}`,
    );

    const schemaChange = await fetch(`${API_URL}/api/organisations/${organisationId}/collections`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${memberToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'Member Should Not Create This', fields: [] }),
    });
    record(
      'An ordinary member cannot change the schema',
      schemaChange.status === 403,
      `status ${String(schemaChange.status)}`,
    );
  } else {
    skip('Role boundaries (member cannot change the schema)', 'set BMSCORE_TOKEN_MEMBER');
  }

  const failed = checks.filter((check) => !check.passed);
  console.log(
    `\n${String(checks.length - failed.length)}/${String(checks.length)} checks passed` +
      `${skipped.length > 0 ? `, ${String(skipped.length)} skipped` : ''}.\n`,
  );

  if (failed.length > 0) {
    logger.error('Cognito authorization verification FAILED', {
      failed: failed.map((check) => check.name),
    });
    process.exit(1);
  }
  logger.info('Cognito authorization verified');
}

main().catch((error: unknown) => {
  logger.error('verification could not run', { error });
  process.exit(1);
});

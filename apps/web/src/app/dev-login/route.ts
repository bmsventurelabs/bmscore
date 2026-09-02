import { redirect } from 'next/navigation';
import { writeSession } from '@/lib/server/session';

/**
 * Signs in locally, where there is no Cognito to sign in against.
 *
 * `apps/web` talks to a real user pool — register, login, verification and password reset
 * are all native Cognito flows and no password ever reaches a database of ours. Nothing
 * emulates that. `@bmscore/auth`'s dev shim issues tokens with the same claim shape so the
 * *verification* path under test is the real one, but it lives on the API side, and this
 * app is a pure HTTP client that must not import from `@bmscore/*`.
 *
 * So this hands the browser a token that is already sitting in this server's environment.
 *
 * ## Why that is not a back door
 *
 * Two guards, and the second is the one that matters:
 *
 *   1. It refuses unless `BMSCORE_RUNTIME_MODE=local`, the same switch that gates the
 *      dev JWT verifier, the local email provider and the in-memory credential store.
 *   2. **The token comes from the environment, never from the request.** There is no user
 *      parameter and nothing to forge — this route can only make you the one user whoever
 *      started the server already configured. Accepting a `?user=` would make it an
 *      impersonation endpoint, which is exactly the shape of thing that survives into a
 *      deployment and is never noticed.
 *
 * Get a token from `pnpm dev:seed-tenant`, which prints one per fixture user, and put it
 * in `apps/web/.env.local` as `DEV_LOGIN_TOKEN`. They expire, so re-seed and replace it.
 */
export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  if (process.env.BMSCORE_RUNTIME_MODE !== 'local') {
    // 404 rather than 403: a deployed stage should not confirm the route exists.
    return new Response('Not found', { status: 404 });
  }

  const accessToken = process.env.DEV_LOGIN_TOKEN;
  if (!accessToken) {
    return new Response(
      'DEV_LOGIN_TOKEN is not set. Run `pnpm dev:seed-tenant`, copy a token for one of the ' +
        'fixture users, and put it in apps/web/.env.local as DEV_LOGIN_TOKEN.',
      { status: 500 },
    );
  }

  // The dev shim's tokens last twelve hours; the cookie should not outlive the token it
  // holds, or the app looks signed in and every request 401s.
  await writeSession({ accessToken, expiresIn: 12 * 60 * 60 });
  redirect('/home');
}

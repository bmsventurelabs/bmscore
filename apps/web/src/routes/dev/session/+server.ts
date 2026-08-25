/**
 * Signs a fixture user in locally, so the app can be worked on without Cognito.
 *
 * Cognito is not emulated by the local stack, so `/login` cannot succeed on a laptop —
 * a gap that has been recorded since Phase 2 as "local development cannot exercise the
 * web login flow". The session lives in an httpOnly cookie by design, which also means
 * no amount of devtools scripting can set one. This route is the missing piece.
 *
 *   pnpm dev:seed-tenant            # prints a bearer token per fixture user
 *   open "http://localhost:5183/dev/session?token=<paste>"
 *
 * **It cannot exist in a deployed build.** `dev` is Vite's compile-time flag, so in a
 * production build the guard below is statically true and this handler is a 404 — the
 * token-accepting branch is not merely unreachable, it is removed. The route is also
 * inert without `BMSCORE_ALLOW_DEV_AUTH`, since the API refuses dev-issued tokens
 * unless it too is in local mode.
 */
import { dev } from '$app/environment';
import { error, redirect } from '@sveltejs/kit';
import { writeSession } from '$lib/server/session';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ url, cookies }) => {
  if (!dev) error(404, 'Not found');

  const token = url.searchParams.get('token');
  if (!token) {
    error(400, 'Pass ?token=<bearer token>. `pnpm dev:seed-tenant` prints one per fixture user.');
  }

  // One hour, matching what the dev token issuer signs. The refresh path is Cognito's
  // and has nothing to refresh against locally.
  writeSession(cookies, { accessToken: token, expiresIn: 3600 });

  redirect(303, url.searchParams.get('next') ?? '/dashboard');
};

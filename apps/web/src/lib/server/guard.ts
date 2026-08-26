/**
 * Route guards.
 *
 * These are called explicitly at the top of each protected Server Component,
 * Server Action or Route Handler rather than from middleware. That is the same
 * choice the SvelteKit app made deliberately: an unguarded route should be a
 * visible omission in a diff, not an invisible default that middleware happens
 * to cover — or happens to stop covering when a matcher pattern changes.
 */
import 'server-only';
import { redirect } from 'next/navigation';
import { readSession, type Session } from './session';

/** Redirects to login when there is no session, preserving where the user was headed. */
export async function requireSession(returnTo?: string): Promise<Session> {
  const session = await readSession();
  if (!session) {
    const target = returnTo ? `/login?next=${encodeURIComponent(returnTo)}` : '/login';
    redirect(target);
  }
  return session;
}

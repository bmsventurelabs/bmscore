import { redirect } from '@sveltejs/kit';
import type { Session } from './session';

/** Redirects to login when there is no session, preserving where the user was headed. */
export function requireSession(session: Session | null, returnTo?: string): Session {
  if (!session) {
    const target = returnTo ? `/login?next=${encodeURIComponent(returnTo)}` : '/login';
    redirect(303, target);
  }
  return session;
}

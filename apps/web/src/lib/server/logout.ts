'use server';

import { redirect } from 'next/navigation';
import { clearSession } from './session';

/**
 * Signing out is a Server Action rather than a GET route on purpose: it must not
 * be reachable by navigation. The SvelteKit version was a POST-only endpoint for
 * exactly this reason — a GET logout lets any page sign the user out with an
 * `<img>` tag. Server Actions are POST-only and origin-checked by Next.js, which
 * is the same protection without hand-rolling it.
 */
export async function logoutAction(): Promise<void> {
  await clearSession();
  redirect('/login');
}

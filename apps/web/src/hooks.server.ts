/**
 * Attaches the session (if any) to every request. Route guards live in the individual
 * `+page.server.ts` load functions rather than here, so an unguarded route is a
 * visible omission rather than an invisible default.
 */
import type { Handle } from '@sveltejs/kit';
import { readSession } from '$lib/server/session';

export const handle: Handle = async ({ event, resolve }) => {
  event.locals.session = readSession(event.cookies);
  return resolve(event);
};

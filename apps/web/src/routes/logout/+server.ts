import { redirect } from '@sveltejs/kit';
import { clearSession } from '$lib/server/session';
import type { RequestHandler } from './$types';

/** POST-only: a GET logout would let any page log the user out via an <img> tag. */
export const POST: RequestHandler = async ({ cookies }) => {
  clearSession(cookies);
  redirect(303, '/login');
};

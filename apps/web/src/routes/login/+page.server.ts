import { fail, redirect } from '@sveltejs/kit';
import { describeCognitoError, login } from '$lib/server/cognito';
import { writeSession } from '$lib/server/session';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
  if (locals.session) redirect(303, '/dashboard');
  return {};
};

export const actions: Actions = {
  default: async ({ request, cookies, url }) => {
    const form = await request.formData();
    const email = String(form.get('email') ?? '')
      .trim()
      .toLowerCase();
    const password = String(form.get('password') ?? '');

    if (!email || !password) {
      return fail(400, { email, error: 'Email and password are required.' });
    }

    try {
      const tokens = await login(email, password);
      writeSession(cookies, tokens);
    } catch (error) {
      if ((error as { name?: string }).name === 'UserNotConfirmedException') {
        redirect(303, `/verify-email?email=${encodeURIComponent(email)}`);
      }
      if (error instanceof Response || (error as { status?: number }).status === 303) throw error;
      return fail(401, { email, error: describeCognitoError(error) });
    }

    // Only accept a same-site relative path, so `?next=` cannot become an open redirect.
    const next = url.searchParams.get('next');
    redirect(303, next?.startsWith('/') && !next.startsWith('//') ? next : '/dashboard');
  },
};

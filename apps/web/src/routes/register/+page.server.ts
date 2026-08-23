import { fail, redirect } from '@sveltejs/kit';
import { describeCognitoError, registerUser } from '$lib/server/cognito';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
  if (locals.session) redirect(303, '/dashboard');
  return {};
};

export const actions: Actions = {
  default: async ({ request }) => {
    const form = await request.formData();
    const email = String(form.get('email') ?? '')
      .trim()
      .toLowerCase();
    const password = String(form.get('password') ?? '');
    const fullName = String(form.get('fullName') ?? '').trim();

    if (!email || !password) {
      return fail(400, { email, error: 'Email and password are required.' });
    }

    try {
      const { userConfirmed } = await registerUser(email, password, fullName || undefined);
      // Cognito is configured to auto-verify by email, so a new user normally lands
      // on the confirmation screen with a code already in their inbox.
      redirect(303, userConfirmed ? '/login' : `/verify-email?email=${encodeURIComponent(email)}`);
    } catch (error) {
      // SvelteKit signals redirects by throwing; let those through untouched.
      if (error instanceof Response || (error as { status?: number }).status === 303) throw error;
      return fail(400, { email, error: describeCognitoError(error) });
    }
  },
};

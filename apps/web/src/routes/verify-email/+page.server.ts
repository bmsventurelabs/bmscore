import { fail, redirect } from '@sveltejs/kit';
import {
  confirmRegistration,
  describeCognitoError,
  resendConfirmationCode,
} from '$lib/server/cognito';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ url }) => ({
  email: url.searchParams.get('email') ?? '',
});

export const actions: Actions = {
  confirm: async ({ request }) => {
    const form = await request.formData();
    const email = String(form.get('email') ?? '')
      .trim()
      .toLowerCase();
    const code = String(form.get('code') ?? '').trim();

    try {
      await confirmRegistration(email, code);
    } catch (error) {
      return fail(400, { email, error: describeCognitoError(error) });
    }
    redirect(303, '/login');
  },

  resend: async ({ request }) => {
    const form = await request.formData();
    const email = String(form.get('email') ?? '')
      .trim()
      .toLowerCase();

    try {
      await resendConfirmationCode(email);
    } catch (error) {
      return fail(400, { email, error: describeCognitoError(error) });
    }
    return { email, sent: true };
  },
};

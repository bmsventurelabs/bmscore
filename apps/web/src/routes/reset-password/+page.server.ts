import { fail, redirect } from '@sveltejs/kit';
import {
  completePasswordReset,
  describeCognitoError,
  startPasswordReset,
} from '$lib/server/cognito';
import type { Actions } from './$types';

export const actions: Actions = {
  request: async ({ request }) => {
    const form = await request.formData();
    const email = String(form.get('email') ?? '')
      .trim()
      .toLowerCase();

    try {
      await startPasswordReset(email);
    } catch (error) {
      return fail(400, { email, error: describeCognitoError(error) });
    }
    return { email, stage: 'confirm' as const };
  },

  confirm: async ({ request }) => {
    const form = await request.formData();
    const email = String(form.get('email') ?? '')
      .trim()
      .toLowerCase();
    const code = String(form.get('code') ?? '').trim();
    const password = String(form.get('password') ?? '');

    try {
      await completePasswordReset(email, code, password);
    } catch (error) {
      return fail(400, { email, stage: 'confirm' as const, error: describeCognitoError(error) });
    }
    redirect(303, '/login');
  },
};

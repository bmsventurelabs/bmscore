'use server';

import { redirect } from 'next/navigation';
import {
  completePasswordReset,
  describeCognitoError,
  startPasswordReset,
} from '@/lib/server/cognito';

export interface ResetPasswordState {
  email?: string;
  error?: string;
  /** Which phase to render. Absent means phase one, asking for the address. */
  stage?: 'confirm';
}

/**
 * Two phases in one action, discriminated by `intent`.
 *
 * The phase lives entirely in the returned state, exactly as it did in SvelteKit:
 * a refresh drops back to phase one, because the emailed code is what carries the
 * flow forward, not anything we persist. Note the asymmetry in the failure paths —
 * a failed `confirm` echoes `stage` so the user keeps their place, while a failed
 * `request` omits it so they land back on the address form.
 */
export async function resetPasswordAction(
  _prev: ResetPasswordState,
  formData: FormData,
): Promise<ResetPasswordState> {
  const email = String(formData.get('email') ?? '')
    .trim()
    .toLowerCase();
  const intent = String(formData.get('intent') ?? '');

  if (intent === 'confirm') {
    const code = String(formData.get('code') ?? '').trim();
    const password = String(formData.get('password') ?? '');

    try {
      await completePasswordReset(email, code, password);
    } catch (error) {
      return { email, stage: 'confirm', error: describeCognitoError(error) };
    }

    redirect('/login');
  }

  try {
    await startPasswordReset(email);
    return { email, stage: 'confirm' };
  } catch (error) {
    return { email, error: describeCognitoError(error) };
  }
}

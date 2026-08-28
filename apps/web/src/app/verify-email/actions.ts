'use server';

import { redirect } from 'next/navigation';
import {
  confirmRegistration,
  describeCognitoError,
  resendConfirmationCode,
} from '@/lib/server/cognito';
import { safeNext, withNext } from '@/lib/server/safe-next';

export interface VerifyEmailState {
  email?: string;
  error?: string;
  /** Set by a successful resend, which returns to the page rather than redirecting. */
  sent?: boolean;
}

/**
 * Both buttons post here and are told apart by an `intent` field.
 *
 * SvelteKit had two named actions writing into one `form` object, so a resend
 * success and a confirm error shared a single render. Splitting them into two
 * `useActionState` hooks would lose that — the alerts would fight over which one
 * is current. One action keeps the original's semantics.
 */
export async function verifyEmailAction(
  _prev: VerifyEmailState,
  formData: FormData,
): Promise<VerifyEmailState> {
  const email = String(formData.get('email') ?? '')
    .trim()
    .toLowerCase();
  const intent = String(formData.get('intent') ?? '');

  if (intent === 'resend') {
    try {
      await resendConfirmationCode(email);
      return { email, sent: true };
    } catch (error) {
      return { email, error: describeCognitoError(error) };
    }
  }

  const code = String(formData.get('code') ?? '').trim();
  try {
    await confirmRegistration(email, code);
  } catch (error) {
    return { email, error: describeCognitoError(error) };
  }

  // Still carrying wherever the user was originally headed — see `registerAction`.
  // Sign-in is the last leg, and it is the one that honours it.
  redirect(withNext('/login', safeNext(formData.get('next'), '')));
}

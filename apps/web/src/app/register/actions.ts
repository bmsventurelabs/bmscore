'use server';

import { redirect } from 'next/navigation';
import { describeCognitoError, registerUser } from '@/lib/server/cognito';
import { safeNext, withNext } from '@/lib/server/safe-next';

export interface RegisterState {
  email?: string;
  error?: string;
}

export async function registerAction(
  _prev: RegisterState,
  formData: FormData,
): Promise<RegisterState> {
  const email = String(formData.get('email') ?? '')
    .trim()
    .toLowerCase();
  const password = String(formData.get('password') ?? '');
  const fullName = String(formData.get('fullName') ?? '').trim();
  /**
   * Where to land once the account exists — an invitation page, in practice.
   *
   * Carried rather than acted on: registering does not accept anything. It rides
   * through verification and sign-in and is honoured on the far side, which is what
   * lets one emailed link survive a three-step detour through Cognito.
   */
  const next = safeNext(formData.get('next'), '');

  if (!email || !password) {
    return { email, error: 'Email and password are required.' };
  }

  let destination: string;
  try {
    const { userConfirmed } = await registerUser(email, password, fullName || undefined);
    // The pool verifies by emailed code, so the normal path is verify-email.
    destination = userConfirmed
      ? withNext('/login', next)
      : withNext(`/verify-email?email=${encodeURIComponent(email)}`, next);
  } catch (error) {
    return { email, error: describeCognitoError(error) };
  }

  redirect(destination);
}

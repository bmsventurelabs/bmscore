'use server';

import { redirect } from 'next/navigation';
import { describeCognitoError, registerUser } from '@/lib/server/cognito';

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

  if (!email || !password) {
    return { email, error: 'Email and password are required.' };
  }

  let destination: string;
  try {
    const { userConfirmed } = await registerUser(email, password, fullName || undefined);
    // The pool verifies by emailed code, so the normal path is verify-email.
    destination = userConfirmed ? '/login' : `/verify-email?email=${encodeURIComponent(email)}`;
  } catch (error) {
    return { email, error: describeCognitoError(error) };
  }

  redirect(destination);
}

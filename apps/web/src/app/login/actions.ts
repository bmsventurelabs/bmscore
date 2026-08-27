'use server';

import { redirect } from 'next/navigation';
import { describeCognitoError, login } from '@/lib/server/cognito';
import { setCurrentEmail, writeSession } from '@/lib/server/session';

export interface LoginState {
  /** Echoed back so the user does not retype it. The password never is. */
  email?: string;
  error?: string;
}

/**
 * Only a same-site relative path is accepted, so `?next=` cannot become an open
 * redirect. `//evil.com` is a protocol-relative URL the browser would treat as
 * absolute, which is why a leading `//` is rejected as well as a missing `/`.
 *
 * This arrives as a hidden form field rather than a query parameter now, which
 * changes nothing about the threat: it was browser-supplied before and it is
 * browser-supplied now, so it is checked here on the server either way.
 */
function safeNext(next: string): string {
  return next.startsWith('/') && !next.startsWith('//') ? next : '/home';
}

export async function loginAction(_prev: LoginState, formData: FormData): Promise<LoginState> {
  const email = String(formData.get('email') ?? '')
    .trim()
    .toLowerCase();
  const password = String(formData.get('password') ?? '');
  const next = String(formData.get('next') ?? '');

  if (!email || !password) {
    return { email, error: 'Email and password are required.' };
  }

  let destination: string;
  try {
    const tokens = await login(email, password);
    await writeSession(tokens);
    await setCurrentEmail(email);
    destination = safeNext(next);
  } catch (error) {
    // An unconfirmed account is not a failure to report — it is a step the user
    // has not finished. Send them to finish it rather than showing an error.
    if ((error as { name?: string }).name === 'UserNotConfirmedException') {
      redirect(`/verify-email?email=${encodeURIComponent(email)}`);
    }
    return { email, error: describeCognitoError(error) };
  }

  // Outside the try/catch on purpose: redirect() signals by throwing, so a catch
  // around it would swallow the redirect and report a generic error instead.
  redirect(destination);
}

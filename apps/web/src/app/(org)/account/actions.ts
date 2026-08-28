'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { ApiRequestError, api, type MeView } from '@/lib/server/api';
import { clearSession, readSession, setCurrentEmail } from '@/lib/server/session';
import { requireSession } from '@/lib/server/guard';

/**
 * The person's own settings.
 *
 * Split from `settings/actions.ts` on the same line the two routes are split: this file
 * only ever acts on whoever is signed in, and none of it takes an organisation. That is
 * not merely tidiness — every credential operation below is authorised by the caller's
 * own access token all the way down to Cognito, and there is no argument any of them
 * could be given that would make them touch a different account.
 */
export interface AccountState {
  error?: string;
  ok?: boolean;
  message?: string;
  /**
   * A freshly associated TOTP secret, carried back so the page can render it once.
   *
   * A field of its own rather than packed into `message`: this is the only thing on
   * this surface that must be displayed exactly and copied by hand, and a string that
   * also has to survive being read as prose would eventually be truncated or
   * sentence-cased by a well-meaning edit. It is never stored and never logged.
   */
  mfa?: { secret: string; uri: string };
}

async function run(operation: () => Promise<AccountState>): Promise<AccountState> {
  try {
    const result = await operation();
    revalidatePath('/account', 'layout');
    return result;
  } catch (error) {
    // The API's messages here are written to be read by the person who hit them —
    // "That is not your current password", "That code is wrong or has expired" — and
    // are the only sentence that says what to do next.
    if (error instanceof ApiRequestError) return { error: error.message };
    return { error: 'Something went wrong. Please try again.' };
  }
}

// --- Profile ---------------------------------------------------------------

export async function updateProfileAction(
  _prev: AccountState,
  formData: FormData,
): Promise<AccountState> {
  const displayName = String(formData.get('display_name') ?? '').trim();
  if (!displayName) return { error: 'A display name is required.' };
  if (displayName.length > 120) return { error: 'Name must be 120 characters or fewer.' };

  const session = await requireSession('/account');
  return run(async () => {
    await api.updateMe(session, { display_name: displayName });
    // The name is in the sidebar, which the root layout renders.
    revalidatePath('/', 'layout');
    return { ok: true };
  });
}

// --- Preferences -----------------------------------------------------------

/**
 * Locale, timezone, date format and notifications, written as one object.
 *
 * Preferences are replaced wholesale by `PATCH /api/me`, not deep-merged, so this must
 * send the *complete* set every time — anything omitted is cleared. That is a deliberate
 * property of the repository (it makes "unset this" expressible), and it means this
 * form has to carry every field, including the ones the person did not touch.
 */
export async function updatePreferencesAction(
  _prev: AccountState,
  formData: FormData,
): Promise<AccountState> {
  const session = await requireSession('/account/preferences');

  const locale = String(formData.get('locale') ?? '').trim();
  const timezone = String(formData.get('timezone') ?? '').trim();
  const rawFormat = String(formData.get('date_format') ?? '');
  const dateFormat =
    rawFormat === 'day_first' || rawFormat === 'month_first' || rawFormat === 'iso'
      ? rawFormat
      : undefined;

  return run(async () => {
    const { user } = await api.getMe(session);

    await api.updateMe(session, {
      preferences: {
        // The theme is owned by the appearance tab and is not on this form, so it is
        // carried through from what is stored — otherwise saving a timezone would
        // silently reset somebody's dark mode.
        ...(user.preferences.theme ? { theme: user.preferences.theme } : {}),
        ...(locale ? { locale } : {}),
        ...(timezone ? { timezone } : {}),
        ...(dateFormat ? { date_format: dateFormat } : {}),
        notifications: {
          approvals: formData.get('notify_approvals') === 'on',
          workflow_failures: formData.get('notify_workflow_failures') === 'on',
          membership_changes: formData.get('notify_membership_changes') === 'on',
          product_updates: formData.get('notify_product_updates') === 'on',
        },
      },
    });

    revalidatePath('/', 'layout');
    return { ok: true };
  });
}

/**
 * The theme, saved on its own.
 *
 * Separate from the preferences form because it is set by clicking a swatch, not by
 * filling in a form and pressing Save — and because the browser has already applied it
 * locally by the time this runs. This is what makes the choice follow the person to
 * their next device rather than living in one browser's storage.
 */
export async function updateThemeAction(formData: FormData): Promise<void> {
  const raw = String(formData.get('theme') ?? '');
  if (raw !== 'system' && raw !== 'light' && raw !== 'dark') return;

  const session = await readSession();
  if (!session) return;

  const { user }: { user: MeView } = await api.getMe(session);
  await api
    .updateMe(session, { preferences: { ...user.preferences, theme: raw } })
    .catch(() => undefined);

  revalidatePath('/', 'layout');
}

// --- Security --------------------------------------------------------------

export async function changePasswordAction(
  _prev: AccountState,
  formData: FormData,
): Promise<AccountState> {
  const current = String(formData.get('current_password') ?? '');
  const next = String(formData.get('new_password') ?? '');
  const confirm = String(formData.get('confirm_password') ?? '');

  if (!current || !next) return { error: 'Both passwords are required.' };
  // Checked here rather than at the API: a mistyped confirmation is a slip in this
  // form, and sending it would spend a Cognito call to be told something the browser
  // already knew.
  if (next !== confirm) return { error: 'The new passwords do not match.' };
  if (next.length < 12) return { error: 'A password must be at least 12 characters.' };

  const session = await requireSession('/account/security');
  return run(async () => {
    await api.changePassword(session, { current_password: current, new_password: next });
    return {
      ok: true,
      // Cognito does not revoke on a password change, and somebody changing theirs
      // because they fear a stolen session needs to know that.
      message:
        'Password changed. Sessions on other devices are still signed in — use "sign out everywhere" if that is what you wanted.',
    };
  });
}

export async function startEmailChangeAction(
  _prev: AccountState,
  formData: FormData,
): Promise<AccountState> {
  const email = String(formData.get('email') ?? '')
    .trim()
    .toLowerCase();
  if (!email) return { error: 'An email address is required.' };

  const session = await requireSession('/account/security');
  return run(async () => {
    await api.startEmailChange(session, email);
    return {
      ok: true,
      message: `We sent a code to ${email}. Enter it below to finish — until you do, you still sign in with your old address.`,
    };
  });
}

export async function confirmEmailChangeAction(
  _prev: AccountState,
  formData: FormData,
): Promise<AccountState> {
  const code = String(formData.get('code') ?? '').trim();
  if (!code) return { error: 'Enter the code we sent you.' };

  const session = await requireSession('/account/security');
  return run(async () => {
    const { user } = await api.confirmEmailChange(session, code);
    // The cookie is a display label with no authority, but a stale one would name the
    // old address in the account menu until the next sign-in.
    if (user.email) await setCurrentEmail(user.email);
    revalidatePath('/', 'layout');
    return { ok: true, message: 'Email address confirmed.' };
  });
}

export async function startMfaAction(
  _prev: AccountState,
  _formData: FormData,
): Promise<AccountState> {
  const session = await requireSession('/account/security');
  return run(async () => {
    const enrolment = await api.startMfaEnrolment(session);
    // The secret travels back through the action's state to be rendered once. It is
    // never stored and never logged — Cognito holds it, and so will the authenticator.
    return { ok: true, message: `${enrolment.secret} ${enrolment.uri}` };
  });
}

export async function confirmMfaAction(
  _prev: AccountState,
  formData: FormData,
): Promise<AccountState> {
  const code = String(formData.get('code') ?? '').trim();
  if (!code) return { error: 'Enter the six-digit code from your authenticator.' };

  const session = await requireSession('/account/security');
  return run(async () => {
    await api.confirmMfaEnrolment(session, code);
    return { ok: true, message: 'Two-factor authentication is on.' };
  });
}

export async function disableMfaAction(
  _prev: AccountState,
  _formData: FormData,
): Promise<AccountState> {
  const session = await requireSession('/account/security');
  return run(async () => {
    await api.disableMfa(session);
    return { ok: true, message: 'Two-factor authentication is off.' };
  });
}

/**
 * Revokes every refresh token and lands on the sign-in page.
 *
 * The local cookie is cleared regardless of what Cognito said. If the revocation
 * succeeded the session is dead anyway; if it failed, signing this browser out is still
 * what the person asked for, and leaving them logged in on the device they are holding
 * would be the wrong way to fail.
 */
export async function signOutEverywhereAction(): Promise<void> {
  const session = await readSession();
  if (session) await api.signOutEverywhere(session).catch(() => undefined);

  await clearSession();
  redirect('/login');
}

/**
 * Server-side session handling.
 *
 * Tokens live in httpOnly, SameSite=Lax cookies and are never readable by
 * client-side JavaScript. This is the concrete measure behind plan.md line 2093
 * ("Tenant DB credentials never reach browser") extended to auth material: an XSS
 * bug in the web app cannot exfiltrate a usable access token.
 *
 * Next.js only permits cookie writes from a Server Action or a Route Handler, so
 * `writeSession`/`clearSession`/`setCurrentOrganisation` must be called from one
 * of those. Reads work anywhere on the server.
 */
import 'server-only';
import { cookies } from 'next/headers';

const ACCESS_TOKEN_COOKIE = 'bmscore_at';
const REFRESH_TOKEN_COOKIE = 'bmscore_rt';
const ORGANISATION_COOKIE = 'bmscore_org';
const WORKSPACE_COOKIE = 'bmscore_ws';
const EMAIL_COOKIE = 'bmscore_email';

export interface Session {
  accessToken: string;
  refreshToken?: string;
  /** The organisation the user is currently viewing. Never used for authorization. */
  organisationId?: string;
  /**
   * The workspace the user was last in. Never used for authorization either — the API
   * resolves the workspace from the URL against `core.workspace_members` on every
   * request, so a forged cookie yields a 404, not somebody else's department.
   */
  workspaceKey?: string;
  /**
   * The signed-in user's email, remembered at sign-in.
   *
   * This was once the only thing the app knew about the person, because no API route
   * returned the caller's own profile. `GET /api/me` now does, and this has been
   * demoted to a **fast path**: `resolveProfile` prefers the real profile and falls
   * back to this when the API cannot be reached, so a transient failure degrades the
   * account menu to an email rather than to nothing.
   *
   * Its authority is unchanged, which is to say none. Nothing reads this to decide
   * anything; it is a label.
   */
  email?: string;
}

const baseCookieOptions = {
  path: '/',
  httpOnly: true,
  sameSite: 'lax',
  /**
   * CloudFront terminates TLS and always serves https, so this is `true` wherever
   * it matters. SvelteKit used to relax `secure` for localhost automatically;
   * Next.js does not, and an unconditional `true` means the browser silently
   * drops every auth cookie over plain-http local dev. Hence the explicit check
   * rather than the bare `true` the SvelteKit version could afford.
   */
  secure: process.env.NODE_ENV === 'production',
} as const;

export async function readSession(): Promise<Session | null> {
  const store = await cookies();
  const accessToken = store.get(ACCESS_TOKEN_COOKIE)?.value;
  if (!accessToken) return null;

  return {
    accessToken,
    refreshToken: store.get(REFRESH_TOKEN_COOKIE)?.value,
    organisationId: store.get(ORGANISATION_COOKIE)?.value,
    workspaceKey: store.get(WORKSPACE_COOKIE)?.value,
    email: store.get(EMAIL_COOKIE)?.value,
  };
}

export async function writeSession(tokens: {
  accessToken: string;
  refreshToken?: string;
  expiresIn: number;
}): Promise<void> {
  const store = await cookies();

  store.set(ACCESS_TOKEN_COOKIE, tokens.accessToken, {
    ...baseCookieOptions,
    maxAge: tokens.expiresIn,
  });

  if (tokens.refreshToken) {
    store.set(REFRESH_TOKEN_COOKIE, tokens.refreshToken, {
      ...baseCookieOptions,
      maxAge: 60 * 60 * 24 * 30,
    });
  }
}

/**
 * Remembers which organisation the user was last looking at. Purely a convenience —
 * the server re-verifies membership on every request, so tampering with this cookie
 * gains nothing (plan.md line 2091).
 */
export async function setCurrentOrganisation(organisationId: string): Promise<void> {
  const store = await cookies();
  store.set(ORGANISATION_COOKIE, organisationId, {
    ...baseCookieOptions,
    maxAge: 60 * 60 * 24 * 30,
  });
}

/**
 * Remembers the workspace, exactly as `setCurrentOrganisation` remembers the
 * organisation — and with exactly as little authority.
 *
 * Must be called from a Server Action or Route Handler: a Server Component cannot write
 * cookies, which is why choosing a workspace is an explicit act rather than a side
 * effect of rendering.
 */
export async function setCurrentWorkspace(workspaceKey: string): Promise<void> {
  const store = await cookies();
  store.set(WORKSPACE_COOKIE, workspaceKey, {
    ...baseCookieOptions,
    maxAge: 60 * 60 * 24 * 30,
  });
}

/**
 * Remembers the signed-in user's email for the profile menu. Display only — see the
 * note on `Session.email`.
 */
export async function setCurrentEmail(email: string): Promise<void> {
  const store = await cookies();
  store.set(EMAIL_COOKIE, email, {
    ...baseCookieOptions,
    maxAge: 60 * 60 * 24 * 30,
  });
}

export async function clearSession(): Promise<void> {
  const store = await cookies();
  for (const name of [
    ACCESS_TOKEN_COOKIE,
    REFRESH_TOKEN_COOKIE,
    ORGANISATION_COOKIE,
    WORKSPACE_COOKIE,
    EMAIL_COOKIE,
  ]) {
    store.delete(name);
  }
}

/**
 * Server-side session handling.
 *
 * Tokens live in httpOnly, SameSite=Lax cookies and are never readable by
 * client-side JavaScript. This is the concrete measure behind plan.md line 2093
 * ("Tenant DB credentials never reach browser") extended to auth material: an XSS
 * bug in the SvelteKit app cannot exfiltrate a usable access token.
 */
import type { Cookies } from '@sveltejs/kit';

const ACCESS_TOKEN_COOKIE = 'bmscore_at';
const REFRESH_TOKEN_COOKIE = 'bmscore_rt';
const ORGANISATION_COOKIE = 'bmscore_org';

export interface Session {
  accessToken: string;
  refreshToken?: string;
  /** The organisation the user is currently viewing. Never used for authorization. */
  organisationId?: string;
}

const baseCookieOptions = {
  path: '/',
  httpOnly: true,
  sameSite: 'lax',
  // CloudFront terminates TLS and always serves https; local dev over http still works
  // because SvelteKit relaxes `secure` for localhost.
  secure: true,
} as const;

export function readSession(cookies: Cookies): Session | null {
  const accessToken = cookies.get(ACCESS_TOKEN_COOKIE);
  if (!accessToken) return null;

  return {
    accessToken,
    refreshToken: cookies.get(REFRESH_TOKEN_COOKIE),
    organisationId: cookies.get(ORGANISATION_COOKIE),
  };
}

export function writeSession(
  cookies: Cookies,
  tokens: { accessToken: string; refreshToken?: string; expiresIn: number },
): void {
  cookies.set(ACCESS_TOKEN_COOKIE, tokens.accessToken, {
    ...baseCookieOptions,
    maxAge: tokens.expiresIn,
  });

  if (tokens.refreshToken) {
    cookies.set(REFRESH_TOKEN_COOKIE, tokens.refreshToken, {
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
export function setCurrentOrganisation(cookies: Cookies, organisationId: string): void {
  cookies.set(ORGANISATION_COOKIE, organisationId, {
    ...baseCookieOptions,
    maxAge: 60 * 60 * 24 * 30,
  });
}

export function clearSession(cookies: Cookies): void {
  for (const name of [ACCESS_TOKEN_COOKIE, REFRESH_TOKEN_COOKIE, ORGANISATION_COOKIE]) {
    cookies.delete(name, { path: '/' });
  }
}

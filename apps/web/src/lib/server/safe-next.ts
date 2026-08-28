/**
 * Where a browser-supplied "go here afterwards" is allowed to point.
 *
 * Lifted out of `login/actions.ts` when the invitation flow gave it three more callers.
 * A `'use server'` file may only export async functions, so this could not have stayed
 * where it was and been shared — and an open-redirect guard copied four times is one
 * that will eventually differ in one of the four.
 *
 * Only a same-site absolute path passes. `//evil.com` is rejected as well as a missing
 * leading slash: a protocol-relative URL is one the browser treats as absolute, which is
 * the form this check exists to catch.
 */
import 'server-only';

export const DEFAULT_NEXT = '/home';

export function safeNext(next: unknown, fallback: string = DEFAULT_NEXT): string {
  if (typeof next !== 'string') return fallback;
  return next.startsWith('/') && !next.startsWith('//') ? next : fallback;
}

/**
 * Appends `?next=` to a path, when there is one worth appending.
 *
 * The value is validated before it is written, not only when it is read back, so a
 * rejected destination never reaches a link somebody could be talked into clicking.
 */
export function withNext(path: string, next: string | undefined): string {
  if (!next) return path;
  const target = safeNext(next, '');
  if (!target) return path;
  return `${path}${path.includes('?') ? '&' : '?'}next=${encodeURIComponent(target)}`;
}

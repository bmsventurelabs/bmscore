/**
 * Keyset ("seek") pagination cursors — plan.md line 781.
 *
 * OFFSET pagination degrades linearly as a collection grows and skips or repeats rows
 * when data changes between pages. A keyset cursor carries the last row's sort value
 * and id instead, so the next page is a range scan the sort index can serve directly.
 *
 * The token is opaque on purpose: base64url of a tiny JSON object. Callers must treat
 * it as a token, which leaves the encoding free to change.
 */
import { InvalidQueryError } from './errors.js';

export interface Cursor {
  /** The sort column's value on the last row, as text. Null when that value was NULL. */
  v: string | null;
  /** The last row's id — the tiebreaker that makes the ordering total. */
  i: string;
}

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export function decodeCursor(token: string): Cursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  } catch {
    throw new InvalidQueryError('Malformed pagination cursor');
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw new InvalidQueryError('Malformed pagination cursor');
  }

  const { v, i } = parsed as { v?: unknown; i?: unknown };
  if (typeof i !== 'string' || !/^\d+$/.test(i)) {
    throw new InvalidQueryError('Malformed pagination cursor');
  }
  if (v !== null && v !== undefined && typeof v !== 'string') {
    throw new InvalidQueryError('Malformed pagination cursor');
  }

  return { v: v ?? null, i };
}

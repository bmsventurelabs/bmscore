import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor } from './cursor.js';
import { InvalidQueryError } from './errors.js';

describe('cursor', () => {
  it('round-trips a value and id', () => {
    expect(decodeCursor(encodeCursor({ v: '2025-01-01', i: '42' }))).toEqual({
      v: '2025-01-01',
      i: '42',
    });
  });

  it('round-trips a null sort value', () => {
    expect(decodeCursor(encodeCursor({ v: null, i: '7' }))).toEqual({ v: null, i: '7' });
  });

  it('survives values that would break a delimiter-based encoding', () => {
    const awkward = 'a:b|c,d"e\'f\\g';
    expect(decodeCursor(encodeCursor({ v: awkward, i: '1' })).v).toBe(awkward);
  });

  it('rejects tokens that are not ours', () => {
    for (const bad of ['', 'not-base64!!', Buffer.from('{}').toString('base64url')]) {
      expect(() => decodeCursor(bad)).toThrow(InvalidQueryError);
    }
  });

  /** A tampered id must not become a SQL fragment downstream. */
  it('rejects a non-numeric id', () => {
    const forged = Buffer.from(JSON.stringify({ v: null, i: '1 OR 1=1' })).toString('base64url');
    expect(() => decodeCursor(forged)).toThrow(InvalidQueryError);
  });
});

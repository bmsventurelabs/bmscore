import { randomBytes } from 'node:crypto';

/**
 * Lowercase Crockford-style base32 alphabet (no i/l/o/u — avoids visually ambiguous
 * characters and profanity in generated identifiers).
 */
const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const TIME_LENGTH = 10;
const RANDOM_LENGTH = 16;

/** ULID-shaped identifier, lowercased so it is safe to embed in AWS resource names. */
export function newId(now: number = Date.now()): string {
  let time = '';
  let remaining = now;
  for (let i = 0; i < TIME_LENGTH; i++) {
    time = ALPHABET[remaining % 32] + time;
    remaining = Math.floor(remaining / 32);
  }

  const bytes = randomBytes(RANDOM_LENGTH);
  let random = '';
  for (let i = 0; i < RANDOM_LENGTH; i++) {
    random += ALPHABET[bytes[i]! % 32];
  }

  return time + random;
}

/**
 * Identifiers are constrained to `[0-9a-z]{26}` precisely so they can be reused
 * verbatim inside RDS cluster identifiers and S3 bucket names, which forbid
 * underscores and uppercase characters.
 */
const ID_PATTERN = /^[0-9a-z]{26}$/;

export function isValidId(value: string): boolean {
  return ID_PATTERN.test(value);
}

export function assertValidId(value: string, label = 'id'): string {
  if (!isValidId(value)) {
    throw new Error(`Invalid ${label}: expected 26 lowercase base32 characters, got "${value}"`);
  }
  return value;
}

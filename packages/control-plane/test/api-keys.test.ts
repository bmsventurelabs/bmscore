/**
 * API keys: the token design, and the two properties everything else rests on.
 *
 * 1. **The secret never appears in what is stored.** Same rule as invitation tokens
 *    (§2.17), and the only reason a leaked table dump is not a set of live credentials.
 * 2. **A key that is revoked or expired is refused**, and the refusal says which — a
 *    person debugging a 401 needs to know whether to un-revoke or re-issue.
 */
import { describe, expect, it } from 'vitest';
import {
  API_KEY_PREFIX,
  apiKeyRefusal,
  createApiKey,
  hashApiKey,
  parseApiKey,
  shouldTouch,
  type ApiKey,
} from '../src/api-keys.js';

const ID = 'a'.repeat(26);
const NOW = new Date('2026-08-28T00:00:00.000Z');

function key(overrides: Partial<ApiKey> = {}): ApiKey {
  return {
    organisation_id: 'b'.repeat(26),
    api_key_id: ID,
    name: 'CI',
    role: 'member',
    token_hash: 'f'.repeat(64),
    created_by: 'user-1',
    created_at: NOW.toISOString(),
    ...overrides,
  };
}

describe('createApiKey', () => {
  it('produces a token that carries its id and a hash that is not the token', () => {
    const minted = createApiKey(ID);

    expect(minted.token.startsWith(`${API_KEY_PREFIX}_${ID}_`)).toBe(true);
    expect(minted.tokenHash).toBe(hashApiKey(minted.token));
    // The property the whole design rests on.
    expect(minted.tokenHash).not.toContain(minted.token);
    expect(minted.token).not.toContain(minted.tokenHash);
  });

  it('is different every time', () => {
    expect(createApiKey(ID).token).not.toBe(createApiKey(ID).token);
  });

  it('carries a scannable prefix', () => {
    // Push protection and secret scanners match on a prefix. A credential with no
    // distinguishing shape is one nobody's tooling can find in a commit.
    expect(createApiKey(ID).token).toMatch(/^bmsk_/);
  });
});

describe('parseApiKey', () => {
  it('recovers the id from a well-formed key', () => {
    const minted = createApiKey(ID);
    expect(parseApiKey(minted.token)).toEqual({ apiKeyId: ID });
  });

  it('rejects anything else without a database round trip', () => {
    // The point of parsing before looking anything up: a malformed header costs a regex.
    expect(parseApiKey('not-a-key')).toBeUndefined();
    expect(parseApiKey(`${API_KEY_PREFIX}_short_abc`)).toBeUndefined();
    expect(parseApiKey('eyJhbGciOiJSUzI1NiJ9.payload.sig')).toBeUndefined();
    expect(parseApiKey('')).toBeUndefined();
  });
});

describe('apiKeyRefusal', () => {
  it('accepts a live key', () => {
    expect(apiKeyRefusal(key(), NOW)).toBeUndefined();
  });

  it('names revocation and expiry separately', () => {
    // Different remedies: one is un-revoke, the other is re-issue.
    expect(apiKeyRefusal(key({ revoked_at: NOW.toISOString() }), NOW)).toContain('revoked');
    expect(
      apiKeyRefusal(key({ expires_at: '2020-01-01T00:00:00.000Z' }), NOW),
    ).toContain('expired');
  });

  it('accepts a key whose expiry is still ahead', () => {
    expect(apiKeyRefusal(key({ expires_at: '2030-01-01T00:00:00.000Z' }), NOW)).toBeUndefined();
  });
});

describe('shouldTouch', () => {
  it('always writes the first use', () => {
    expect(shouldTouch(key(), NOW)).toBe(true);
  });

  it('does not write again within the hour', () => {
    // The whole reason this function exists: without it, every authenticated request in
    // the platform carries a DynamoDB write.
    const recent = new Date(NOW.getTime() - 60_000).toISOString();
    expect(shouldTouch(key({ last_used_at: recent }), NOW)).toBe(false);
  });

  it('writes again once it is stale', () => {
    const old = new Date(NOW.getTime() - 3 * 60 * 60_000).toISOString();
    expect(shouldTouch(key({ last_used_at: old }), NOW)).toBe(true);
  });
});

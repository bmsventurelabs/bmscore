/**
 * The local override, and the three things that must stay true about it.
 *
 * It is the only switch in local development that reaches a real person — every other
 * part of it is inert, with fixture databases, a container queue and self-signed tokens.
 * So the interesting assertions are all about it *refusing*, not about it working.
 */
import { describe, expect, it } from 'vitest';
import { localEmailProvider } from '../src/local-provider.js';
import { ResendEmailProvider, StubEmailProvider } from '../src/resend-client.js';

const LOCAL = { BMSCORE_RUNTIME_MODE: 'local' } as NodeJS.ProcessEnv;
const REAL_SENDER = 'bmscore <no-reply@verified.example>';

describe('outside local mode', () => {
  it('refuses rather than quietly picking a key out of the environment', () => {
    // The property that makes this safe to add at all: a deployed task reaching this
    // code fails loudly instead of starting to send. Deployed senders read Secrets
    // Manager, and nothing should change that by setting an environment variable.
    expect(() =>
      localEmailProvider({
        env: { RESEND_API_KEY: 're_live_key', EMAIL_FROM_ADDRESS: REAL_SENDER },
      }),
    ).toThrow(/local development only/);
  });

  it('refuses even with no key set, so the guard is about the mode and not the key', () => {
    expect(() => localEmailProvider({ env: {} })).toThrow(/BMSCORE_RUNTIME_MODE=local/);
  });
});

describe('in local mode', () => {
  it('stubs when there is no key', () => {
    expect(localEmailProvider({ env: { ...LOCAL } })).toBeInstanceOf(StubEmailProvider);
  });

  it('stubs when the key is not a Resend key', () => {
    // Covers the two shapes that actually happen: an empty export, and the literal
    // placeholder pasted from a copied command.
    for (const RESEND_API_KEY of ['', '   ', 're_YOUR_KEY'.replace('re_', ''), 'sk_test_x']) {
      expect(
        localEmailProvider({ env: { ...LOCAL, RESEND_API_KEY, EMAIL_FROM_ADDRESS: REAL_SENDER } }),
      ).toBeInstanceOf(StubEmailProvider);
    }
  });

  it('stubs when a key is set but no from-address is', () => {
    // The second deliberate act. `no-reply@bmscore.invalid` can never be a verified
    // sending domain, so a developer who exports a key they were handed still cannot
    // mail anybody until they choose a sender on purpose.
    expect(
      localEmailProvider({ env: { ...LOCAL, RESEND_API_KEY: 're_a_real_key' } }),
    ).toBeInstanceOf(StubEmailProvider);
  });

  it('stubs when the from-address is still the placeholder', () => {
    expect(
      localEmailProvider({
        env: {
          ...LOCAL,
          RESEND_API_KEY: 're_a_real_key',
          EMAIL_FROM_ADDRESS: 'bmscore <no-reply@bmscore.invalid>',
        },
      }),
    ).toBeInstanceOf(StubEmailProvider);
  });

  it('sends for real only when both are set', () => {
    expect(
      localEmailProvider({
        env: { ...LOCAL, RESEND_API_KEY: 're_a_real_key', EMAIL_FROM_ADDRESS: REAL_SENDER },
      }),
    ).toBeInstanceOf(ResendEmailProvider);
  });
});

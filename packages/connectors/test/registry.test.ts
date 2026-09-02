/**
 * Boot validation for the connector allowlist.
 *
 * This is the same argument `resolveAllowedModels` makes: a deployment that names a
 * connector it cannot serve must fail at process start, where ECS surfaces it as a failed
 * deployment and a circuit-breaker rollback — not six hours later as a tool that quietly
 * stopped working.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  buildRegistry,
  requireAllowedConnector,
  requireOperation,
  resolveAllowedConnectors,
  UnknownOperationError,
  type ConnectorAdapter,
} from '../src/index.js';

function stubAdapter(key: 'xero' | 'sage'): ConnectorAdapter {
  return {
    descriptor: {
      key,
      label: key,
      auth: 'oauth2',
      operations: [
        {
          key: 'list_things',
          label: 'List things',
          action: 'read',
          input: z.object({}),
          description: 'lists things',
        },
      ],
    },
    authorizeUrl: () => 'https://example.invalid',
    exchangeCode: () => Promise.resolve({ accessToken: 'a' }),
    refresh: () => Promise.resolve({ accessToken: 'a' }),
    call: () => Promise.resolve({}),
  };
}

const registry = buildRegistry([stubAdapter('xero'), stubAdapter('sage')]);

describe('resolveAllowedConnectors', () => {
  /**
   * The one place this deliberately differs from the model allowlist.
   *
   * An unset `BEDROCK_ALLOWED_MODELS` means the whole catalogue, because running a model
   * is the platform's own business. An unset `CONNECTOR_ALLOWLIST` means **none**:
   * reaching into a customer's accounting system on their behalf is opt-in per stage, and
   * a deployment that forgot to configure it must offer nothing rather than everything.
   */
  it('offers nothing when the allowlist is unset', () => {
    expect(resolveAllowedConnectors(registry, {})).toEqual([]);
    expect(resolveAllowedConnectors(registry, { CONNECTOR_ALLOWLIST: '' })).toEqual([]);
    expect(resolveAllowedConnectors(registry, { CONNECTOR_ALLOWLIST: '  ,  ' })).toEqual([]);
  });

  it('returns only what is named, in the order named', () => {
    const allowed = resolveAllowedConnectors(registry, { CONNECTOR_ALLOWLIST: 'sage, xero' });
    expect(allowed.map((adapter) => adapter.descriptor.key)).toEqual(['sage', 'xero']);
  });

  it('refuses a key that is not in the catalogue', () => {
    expect(() => resolveAllowedConnectors(registry, { CONNECTOR_ALLOWLIST: 'xerox' })).toThrow(
      /not in the catalogue/,
    );
  });

  /**
   * The failure that matters most, and the one a looser check would miss: a *real*
   * connector key naming an adapter this build does not have — because its credentials
   * were never configured. Skipping it would leave an operator believing Sage is
   * available and an agent finding out otherwise.
   */
  it('refuses a real key with no compiled adapter', () => {
    const partial = buildRegistry([stubAdapter('xero')]);
    expect(() => resolveAllowedConnectors(partial, { CONNECTOR_ALLOWLIST: 'xero,sage' })).toThrow(
      /no compiled adapter: sage/,
    );
  });

  it('refuses two adapters claiming one key', () => {
    expect(() => buildRegistry([stubAdapter('xero'), stubAdapter('xero')])).toThrow(
      /claim the key "xero"/,
    );
  });
});

describe('requireAllowedConnector', () => {
  /**
   * Not-allowed and not-known must be indistinguishable, for the same reason
   * `assertCanStartWorkflow` refuses identically: the caller learns what it may use,
   * never what the deployment is withholding.
   */
  it('refuses an allowed-but-not-here connector the same way as an unknown one', () => {
    const allowed = resolveAllowedConnectors(registry, { CONNECTOR_ALLOWLIST: 'xero' });
    const withheld = (() => {
      try {
        requireAllowedConnector('sage', allowed);
      } catch (error) {
        return (error as Error).message;
      }
      return '';
    })();
    const unknown = (() => {
      try {
        requireAllowedConnector('nonesuch', allowed);
      } catch (error) {
        return (error as Error).message;
      }
      return '';
    })();

    expect(withheld).toContain('Unknown or unavailable connector');
    expect(unknown).toContain('Unknown or unavailable connector');
    expect(withheld.replace('sage', 'X')).toEqual(unknown.replace('nonesuch', 'X'));
  });
});

describe('requireOperation', () => {
  it('refuses an operation the descriptor does not declare', () => {
    const adapter = stubAdapter('xero');
    expect(() => requireOperation(adapter, 'delete_everything')).toThrow(UnknownOperationError);
    expect(requireOperation(adapter, 'list_things').action).toBe('read');
  });
});

/**
 * The connector catalogue and the deployment allowlist.
 *
 * Follows `MODEL_CATALOGUE` (`packages/agents/src/models.ts`) deliberately, because the
 * two solve the same problem: an operator-controlled list of third parties this platform
 * is willing to talk to, where being *in* the list and being *available* are different
 * facts.
 *
 * Three properties carried over from that file:
 *
 *   - **Capability is recorded per entry, never inferred from the key.** `auth` and the
 *     operation list are stated by the adapter, not derived from its name.
 *   - **The public key is distinct from the vendor id.** `xero` is ours; the API host is
 *     theirs, and nothing outside an adapter should ever see the second.
 *   - **The allowlist is validated at boot**, the way `ModelFactory.fromEnv` validates
 *     the model allowlist, so a typo in `CONNECTOR_ALLOWLIST` fails the deployment
 *     rather than the first call an agent makes six hours later.
 *
 * One difference, and it is the important one: an unset model allowlist means *the whole
 * catalogue*, but an unset connector allowlist means **none**. Reaching a third party on
 * a customer's behalf is opt-in per stage; running a model is not.
 */
import {
  isConnectorKey,
  UnknownOperationError,
  type ConnectorAdapter,
  type ConnectorKey,
  type ConnectorOperation,
} from './types.js';

/**
 * Every adapter compiled into the platform, keyed by its public key.
 *
 * Registration is explicit rather than a directory scan: an adapter that is present but
 * unregistered is dead code, which is visible; a directory scan that silently picks up a
 * half-written file is not.
 */
export type ConnectorRegistry = ReadonlyMap<ConnectorKey, ConnectorAdapter>;

export function buildRegistry(adapters: readonly ConnectorAdapter[]): ConnectorRegistry {
  const map = new Map<ConnectorKey, ConnectorAdapter>();
  for (const adapter of adapters) {
    const key = adapter.descriptor.key;
    if (map.has(key)) {
      throw new Error(`Two connector adapters claim the key "${key}"`);
    }
    map.set(key, adapter);
  }
  return map;
}

/**
 * The subset of the registry this deployment permits.
 *
 * `CONNECTOR_ALLOWLIST` is a comma-separated list of connector keys. Unset or empty
 * means **none**, not all — see the header. An unknown key is a deployment error and is
 * refused loudly rather than skipped, for the same reason `resolveAllowedModels` refuses:
 * silently serving a smaller allowlist than the operator asked for is the kind of thing
 * nobody notices until something stops working.
 */
export function resolveAllowedConnectors(
  registry: ConnectorRegistry,
  env: NodeJS.ProcessEnv = process.env,
): ConnectorAdapter[] {
  const configured = (env.CONNECTOR_ALLOWLIST ?? '')
    .split(',')
    .map((key) => key.trim())
    .filter(Boolean);

  if (configured.length === 0) return [];

  const malformed = configured.filter((key) => !isConnectorKey(key));
  if (malformed.length > 0) {
    throw new Error(
      `CONNECTOR_ALLOWLIST names connectors that are not in the catalogue: ${malformed.join(', ')}`,
    );
  }

  const unregistered = configured.filter((key) => !registry.has(key as ConnectorKey));
  if (unregistered.length > 0) {
    throw new Error(
      `CONNECTOR_ALLOWLIST names connectors with no compiled adapter: ${unregistered.join(', ')}`,
    );
  }

  const resolved: ConnectorAdapter[] = [];
  for (const key of configured) {
    const adapter = registry.get(key as ConnectorKey);
    if (adapter) resolved.push(adapter);
  }
  return resolved;
}

/**
 * Resolves a requested connector key against the allowlist.
 *
 * A connector that exists in the catalogue but is not allowed here fails identically to
 * one that does not exist — the caller learns what it may use, never what the deployment
 * happens to be withholding. `requireAllowedModel` refuses the same way, and
 * `assertCanStartWorkflow` refuses the same way one level down.
 */
export function requireAllowedConnector(
  key: string,
  allowed: readonly ConnectorAdapter[],
): ConnectorAdapter {
  const found = allowed.find((adapter) => adapter.descriptor.key === key);
  if (!found) {
    throw new Error(
      `Unknown or unavailable connector "${key}". Available: ${
        allowed.map((a) => a.descriptor.key).join(', ') || '(none)'
      }`,
    );
  }
  return found;
}

/** The operation, or `undefined`. */
export function findOperation(
  adapter: ConnectorAdapter,
  op: string,
): ConnectorOperation | undefined {
  return adapter.descriptor.operations.find((operation) => operation.key === op);
}

/** The operation, or a refusal. Used wherever the absence is a caller error. */
export function requireOperation(adapter: ConnectorAdapter, op: string): ConnectorOperation {
  const found = findOperation(adapter, op);
  if (!found) throw new UnknownOperationError(adapter.descriptor.key, op);
  return found;
}

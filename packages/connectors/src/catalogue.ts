/**
 * The catalogue as the UI and the permission grid see it.
 *
 * Deliberately not the adapters themselves. `apps/web` renders a connector's operations
 * to build the grant grid, and `apps/api` returns them from a route — neither should hold
 * a live adapter, which carries client secrets and an HTTP client. This is the projection
 * that crosses those boundaries: names, labels and actions, no credentials and no `call`.
 *
 * Zod schemas are dropped for the same reason: they do not survive JSON, and the only
 * consumer that needs one is the tool builder, which has the adapter anyway.
 */
import type {
  ConnectorAdapter,
  ConnectorAction,
  ConnectorDescriptor,
  ConnectorKey,
} from './types.js';

export interface ConnectorCatalogueEntry {
  key: ConnectorKey;
  label: string;
  auth: string;
  operations: { key: string; label: string; action: ConnectorAction; description: string }[];
}

/**
 * The projection, from descriptors.
 *
 * This is what `apps/api` calls. It takes descriptors rather than adapters precisely so
 * that the API never needs one: an adapter carries a client id and secret, and importing
 * one into the API would compile perfectly while putting connector credentials in the
 * tier that also reaches every tenant database.
 */
export function describeDescriptors(
  descriptors: readonly ConnectorDescriptor[],
): ConnectorCatalogueEntry[] {
  return descriptors.map((descriptor) => ({
    key: descriptor.key,
    label: descriptor.label,
    auth: descriptor.auth,
    operations: descriptor.operations.map((operation) => ({
      key: operation.key,
      label: operation.label,
      action: operation.action,
      description: operation.description,
    })),
  }));
}

/** The same projection for the adapters egress actually holds. */
export function describeConnectors(
  adapters: readonly ConnectorAdapter[],
): ConnectorCatalogueEntry[] {
  return describeDescriptors(adapters.map((adapter) => adapter.descriptor));
}

/**
 * Every connector descriptor, as pure data.
 *
 * Separate from the adapters on purpose. An adapter holds a client id, a client secret
 * and an HTTP client, and belongs only in `apps/egress`. A *descriptor* is a list of
 * names, labels and argument schemas — it has to be readable in `packages/agents` (to
 * build an agent's tool schemas), in `apps/api` (to render the permission grid) and in
 * `apps/web`, none of which may hold a credential.
 *
 * So the two are exported separately, and the agent tier imports this file rather than
 * `adapters/`. Importing an adapter into the API would compile perfectly and would put
 * connector client secrets in the tier that also reaches every tenant database.
 */
import { sageDescriptor } from './adapters/sage.js';
import { xeroDescriptor } from './adapters/xero.js';
import type { ConnectorDescriptor, ConnectorKey } from './types.js';

export const CONNECTOR_DESCRIPTORS: readonly ConnectorDescriptor[] = [
  xeroDescriptor,
  sageDescriptor,
];

export function findDescriptor(key: string): ConnectorDescriptor | undefined {
  return CONNECTOR_DESCRIPTORS.find((descriptor) => descriptor.key === key);
}

/**
 * The descriptor and operation a grant names, or `undefined`.
 *
 * `undefined` is a legitimate answer rather than an error: a grant can outlive the
 * operation it names — an adapter drops `list_reports`, the row stays. The caller decides
 * what that means. The tool builder skips it, which is the deny-by-default reading and
 * the only safe one.
 */
export function findDescribedOperation(
  connectorKey: string,
  operationKey: string,
):
  | { descriptor: ConnectorDescriptor; operation: ConnectorDescriptor['operations'][number] }
  | undefined {
  const descriptor = findDescriptor(connectorKey);
  if (!descriptor) return undefined;
  const operation = descriptor.operations.find((entry) => entry.key === operationKey);
  if (!operation) return undefined;
  return { descriptor, operation };
}

export function connectorKeys(): ConnectorKey[] {
  return CONNECTOR_DESCRIPTORS.map((descriptor) => descriptor.key);
}

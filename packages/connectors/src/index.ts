export {
  CONNECTOR_KEYS,
  ConnectorError,
  UnknownOperationError,
  isConnectorKey,
  type ConnectorAction,
  type ConnectorAdapter,
  type ConnectorAuthKind,
  type ConnectorDescriptor,
  type ConnectorKey,
  type ConnectorOperation,
  type StoredCredential,
} from './types.js';

export {
  buildRegistry,
  findOperation,
  requireAllowedConnector,
  requireOperation,
  resolveAllowedConnectors,
  type ConnectorRegistry,
} from './registry.js';

export { jsonRequest, type HttpOptions, type JsonRequest } from './http.js';

export {
  XeroAdapter,
  xeroDescriptor,
  XERO_SCOPES,
  type XeroAdapterOptions,
} from './adapters/xero.js';
export {
  SageAdapter,
  sageDescriptor,
  SAGE_SCOPES,
  type SageAdapterOptions,
} from './adapters/sage.js';

export {
  describeConnectors,
  describeDescriptors,
  type ConnectorCatalogueEntry,
} from './catalogue.js';

export {
  CONNECTOR_DESCRIPTORS,
  connectorKeys,
  findDescribedOperation,
  findDescriptor,
} from './descriptors.js';

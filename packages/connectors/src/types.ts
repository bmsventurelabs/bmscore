/**
 * The connector module system (§2.28).
 *
 * A connector is a third-party system the platform can call on a tenant's behalf: Xero,
 * Sage, Pastel, a bank feed, a payroll provider. Every one of them is reached the same
 * way — through `apps/egress`, the one process with a route to the internet — and every
 * one of them is described by the same three shapes below.
 *
 * ## Why a descriptor and not just a class
 *
 * The descriptor is *data*, and that is what makes the rest of the system possible
 * without special-casing providers. The permission grid renders from
 * `descriptor.operations`; the agent's tool schema is built from the same list; the
 * `action` field on each operation is what the grant is recorded against. A provider
 * that only declared methods would leave every one of those places guessing.
 *
 * ## `action` is the permission axis
 *
 * `'read' | 'write'` rather than the four booleans collection grants carry. A connector
 * operation is somebody else's API: we do not know whether `POST /invoices` creates or
 * updates, and pretending to would produce a grid whose checkboxes do not correspond to
 * anything. Two verbs we can actually defend are better than four we cannot.
 *
 * ## `description` is written for the model, not for a person
 *
 * It becomes the tool description an agent reads when deciding whether to call the
 * operation. `label` is what a person sees in the permission grid. Conflating them
 * produces either an unhelpful UI or an unhelpful prompt.
 */
import type { z } from 'zod';

/**
 * Every connector this platform knows how to speak to.
 *
 * The `TEMPLATE_KEYS` idiom (`packages/templates/src/definitions/types.ts`): a `const`
 * tuple, a union derived from it, and a guard used at the route boundary so a string
 * off the wire becomes a `ConnectorKey` in exactly one place.
 *
 * Presence here is not availability. A deployment offers the subset named by
 * `CONNECTOR_ALLOWLIST`, which defaults to none — connectors are opt-in per stage.
 */
export const CONNECTOR_KEYS = ['xero', 'sage', 'pastel', 'bank_feed', 'payroll'] as const;
export type ConnectorKey = (typeof CONNECTOR_KEYS)[number];

export function isConnectorKey(value: string): value is ConnectorKey {
  return (CONNECTOR_KEYS as readonly string[]).includes(value);
}

/** How a connector authenticates. Drives which half of the adapter interface is used. */
export type ConnectorAuthKind = 'oauth2' | 'api_key' | 'basic';

/** Read or write, and nothing finer. See the header for why. */
export type ConnectorAction = 'read' | 'write';

export interface ConnectorOperation {
  /** Stable, snake_case, unique within a connector: `list_invoices`. */
  key: string;
  /** Shown in the permission grid. */
  label: string;
  /** The permission axis this operation is granted against. */
  action: ConnectorAction;
  /** Validates the arguments before anything leaves the VPC. */
  input: z.ZodType;
  /** Written for the model — this becomes the tool description. */
  description: string;
}

export interface ConnectorDescriptor {
  key: ConnectorKey;
  label: string;
  auth: ConnectorAuthKind;
  operations: readonly ConnectorOperation[];
}

/**
 * A stored credential, as it sits in Secrets Manager at
 * `bmscore/<stage>/connector/<organisationId>/<provider>`.
 *
 * **Never under `bmscore/<stage>/tenant/*`.** That prefix holds tenant database
 * passwords and is granted to every application task; this one is granted to `apps/egress`
 * alone. §2.28 states the rule; `egress.test.ts` does not assert it, because IAM policy
 * text is the wrong place to prove it — the grant helper in `shared-compute-stack.ts`
 * is where it is visible.
 */
export interface StoredCredential {
  accessToken: string;
  refreshToken?: string;
  /** Epoch milliseconds. Absent for credentials that do not expire (`api_key`, `basic`). */
  expiresAt?: number;
  /**
   * Provider-side account identifier — Xero's tenant id, a Sage company id. Named
   * `remoteId` rather than `tenantId` on purpose: `tenantId` means *our* tenant
   * everywhere else in this codebase, and one collision there would be very expensive.
   */
  remoteId?: string;
  /** Anything else the provider needs on a later call. Opaque to the platform. */
  extra?: Record<string, string>;
}

export interface ConnectorAdapter {
  readonly descriptor: ConnectorDescriptor;
  /** The URL to send a browser to. `state` is verified on the way back. */
  authorizeUrl(state: string, redirectUri: string): string;
  exchangeCode(code: string, redirectUri: string): Promise<StoredCredential>;
  refresh(credential: StoredCredential): Promise<StoredCredential>;
  call(op: string, args: unknown, credential: StoredCredential): Promise<unknown>;
}

/**
 * A connector call that failed, and whether trying again could ever help.
 *
 * Same contract as `EmailSendError` (`packages/notifications/src/resend-client.ts`) and
 * for the same reason: the caller has to choose between retrying and surfacing, and a
 * bare `Error` forces it to guess. 429 and 5xx resolve on their own; other 4xx will not.
 */
export class ConnectorError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'ConnectorError';
  }
}

/** Raised when an operation key is not in the adapter's descriptor. */
export class UnknownOperationError extends ConnectorError {
  constructor(connector: string, op: string) {
    super(`Connector "${connector}" has no operation "${op}"`, false);
    this.name = 'UnknownOperationError';
  }
}

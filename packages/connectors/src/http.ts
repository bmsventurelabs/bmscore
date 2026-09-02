/**
 * The HTTP shape every connector adapter uses.
 *
 * Copied from `packages/notifications/src/resend-client.ts`, which is the platform's one
 * existing third-party HTTP client and got the four decisions right:
 *
 *   - **Global `fetch`, not a vendor SDK.** An SDK for each of Xero, Sage, Pastel, a
 *     bank feed and a payroll provider is five dependency trees, five auth models and
 *     five upgrade cadences inside the one process that has internet access. The APIs
 *     are REST; `fetch` is enough.
 *   - **`fetchImpl` is injectable.** It is what lets an adapter be tested against a
 *     recorded response without a network, and it is the only reason the Xero adapter's
 *     tests run in CI.
 *   - **An `AbortController` timeout on every call.** A hung third party must not hold a
 *     connection open indefinitely; egress serves the agent tier, which is serving a
 *     person waiting for a reply.
 *   - **Errors classified retryable or not.** 429 and 5xx resolve on their own; other
 *     4xx will not. A caller that has to guess retries a 403 forever.
 */
import { ConnectorError } from './types.js';

export interface HttpOptions {
  /** Injected by tests. Defaults to the global. */
  fetchImpl?: typeof fetch;
  /**
   * Milliseconds before a call is abandoned. Accounting APIs are slow — Xero's own
   * guidance allows several seconds for a report — so this is longer than the 10 s the
   * email client uses, and still far short of any queue visibility timeout.
   */
  timeoutMs?: number;
}

export interface JsonRequest {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  url: string;
  headers?: Record<string, string>;
  /** Sent as JSON when an object, as-is when a string (form-encoded token exchanges). */
  body?: unknown;
}

const DEFAULT_TIMEOUT_MS = 20_000;

/**
 * One JSON call, with the timeout and the error classification applied.
 *
 * Returns the parsed body. A 2xx with an unparseable body is a non-retryable error
 * rather than `undefined`: an adapter that silently receives `undefined` produces a tool
 * result claiming success with no data, which is worse than a refusal.
 */
export async function jsonRequest<T>(request: JsonRequest, options: HttpOptions = {}): Promise<T> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  const isForm = typeof request.body === 'string';
  const headers: Record<string, string> = {
    accept: 'application/json',
    ...(request.body === undefined
      ? {}
      : { 'content-type': isForm ? 'application/x-www-form-urlencoded' : 'application/json' }),
    ...request.headers,
  };

  let response: Response;
  try {
    response = await fetchImpl(request.url, {
      method: request.method,
      headers,
      ...(request.body === undefined
        ? {}
        : { body: isForm ? (request.body as string) : JSON.stringify(request.body) }),
      signal: controller.signal,
    });
  } catch (error) {
    // A network failure or a timeout. Both are worth retrying, and both look identical
    // from here — `AbortError` is not distinguishable in a way that changes the answer.
    throw new ConnectorError(`Could not reach the provider: ${(error as Error).message}`, true);
  } finally {
    clearTimeout(timer);
  }

  const text = await response.text();

  if (!response.ok) {
    const retryable = response.status === 429 || response.status >= 500;
    throw new ConnectorError(
      // Truncated: a provider error body can be a full HTML page, and the whole of it
      // would end up in a log line and possibly in a model's context.
      `Provider returned ${String(response.status)}: ${text.slice(0, 500)}`,
      retryable,
      response.status,
    );
  }

  if (text.length === 0) return undefined as T;

  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ConnectorError(
      'Provider returned a 2xx with an unparseable body',
      false,
      response.status,
    );
  }
}

/**
 * The webhook front door, driven through the real Fastify app.
 *
 * Through the app rather than against the route function, because the thing most likely to
 * break here is not the route body — it is the **content-type parser**. Fastify's default
 * JSON parser discards the raw bytes, and every provider signs the exact bytes it sent, so
 * a change there breaks signature verification for every tenant at once while every unit
 * test of the adapter keeps passing. `app.inject` exercises the parser; a direct call does
 * not.
 *
 * The second theme is that **almost everything answers 200**. A provider that receives an
 * error retries for about half an hour and then disables the endpoint — for every tenant
 * on it, not just the one whose message failed. The one exception is a bad signature.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import type { ChannelEndpoint } from '@bmscore/control-plane';
import { buildChannelRegistry, resolveAllowedChannels, verifyReplyTicket } from '@bmscore/channels';
import type { QueueMessage } from '@bmscore/events';
import { createLogger } from '@bmscore/shared';
import { buildApp } from '../src/app.js';
import type { IngressContext } from '../src/context.js';

const SECRET = 'meta-app-secret';
/** The key ingress signs reply tickets with; egress verifies against the same one. */
const TICKET_KEY = 'reply-ticket-key';

const ENDPOINT: ChannelEndpoint = {
  endpoint_key: 'whatsapp:pn-1',
  provider: 'whatsapp',
  organisation_id: 'org_1',
  tenant_id: 'tnt_1',
  channel_key: 'chan_support',
  created_at: new Date().toISOString(),
};

let queued: { message: QueueMessage; groupId: string; deduplicationId: string }[] = [];
let endpoints: Map<string, ChannelEndpoint>;

function context(overrides: Partial<IngressContext> = {}): IngressContext {
  return {
    logger: createLogger({}, 'error', () => undefined),
    adapters: resolveAllowedChannels(buildChannelRegistry(), { CHANNEL_ALLOWLIST: 'whatsapp' }),
    secrets: { signingSecret: () => Promise.resolve(SECRET) },
    endpoints: {
      get: (provider: string, routeKey: string) =>
        Promise.resolve(endpoints.get(`${provider}:${routeKey}`)),
    },
    queue: {
      send: (message, groupId, deduplicationId) => {
        queued.push({ message, groupId, deduplicationId });
        return Promise.resolve();
      },
    },
    limiter: { take: () => true },
    replyTicketKey: TICKET_KEY,
    ...overrides,
  };
}

function body(messages: unknown[], phoneNumberId = 'pn-1'): string {
  return JSON.stringify({
    entry: [{ changes: [{ value: { metadata: { phone_number_id: phoneNumberId }, messages } }] }],
  });
}

function sign(payload: string, secret = SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

const ONE_MESSAGE = [
  { id: 'wamid.1', from: '27820001111', timestamp: '1700000000', text: { body: 'hello' } },
];

async function post(payload: string, headers: Record<string, string> = {}, ctx = context()) {
  const app = await buildApp(ctx);
  const response = await app.inject({
    method: 'POST',
    url: '/webhooks/whatsapp',
    headers: { 'content-type': 'application/json', ...headers },
    payload,
  });
  await app.close();
  return response;
}

beforeEach(() => {
  queued = [];
  endpoints = new Map([[ENDPOINT.endpoint_key, ENDPOINT]]);
});

describe('signature verification', () => {
  /**
   * The one that would break silently. If the parser ever stops keeping the raw bytes,
   * the HMAC is computed over a re-serialised body and this fails — which is the whole
   * reason the test drives the app rather than the adapter.
   */
  it('accepts a body signed over the exact bytes sent', async () => {
    const payload = body(ONE_MESSAGE);
    const response = await post(payload, { 'x-hub-signature-256': sign(payload) });

    expect(response.statusCode).toBe(200);
    expect(queued).toHaveLength(1);
  });

  it('rejects a wrong signature with 401, not 200', async () => {
    const payload = body(ONE_MESSAGE);
    const response = await post(payload, { 'x-hub-signature-256': sign(payload, 'wrong') });

    expect(response.statusCode).toBe(401);
    expect(queued).toEqual([]);
  });

  it('rejects an unsigned request', async () => {
    const response = await post(body(ONE_MESSAGE));
    expect(response.statusCode).toBe(401);
  });

  /**
   * An unconfigured provider must refuse, never accept. A missing secret that defaulted to
   * empty and compared equal would open the endpoint to anyone who found the URL.
   */
  it('rejects everything when no signing secret is configured', async () => {
    const payload = body(ONE_MESSAGE);
    const response = await post(
      payload,
      { 'x-hub-signature-256': sign(payload) },
      context({ secrets: { signingSecret: () => Promise.resolve(undefined) } }),
    );
    expect(response.statusCode).toBe(401);
    expect(queued).toEqual([]);
  });
});

describe('the Meta subscription handshake', () => {
  /**
   * Before verification, and deliberately: Meta's GET is not signed, so requiring a
   * signature would make it impossible ever to register the endpoint. It carries no body
   * and can cause nothing.
   */
  it('echoes hub.challenge as text/plain without a signature', async () => {
    const app = await buildApp(context());
    const response = await app.inject({
      method: 'GET',
      url: '/webhooks/whatsapp?hub.mode=subscribe&hub.challenge=42&hub.verify_token=t',
    });
    await app.close();

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/plain');
    expect(response.body).toBe('42');
  });
});

describe('routing', () => {
  it('enqueues one message per message in the POST', async () => {
    const payload = body([
      ...ONE_MESSAGE,
      { id: 'wamid.2', from: '27820001111', timestamp: '1700000001', text: { body: 'again' } },
    ]);
    await post(payload, { 'x-hub-signature-256': sign(payload) });

    expect(queued).toHaveLength(2);
    expect(queued[0]?.message).toMatchObject({
      type: 'channel_message',
      organisationId: 'org_1',
      tenantId: 'tnt_1',
      channelKey: 'chan_support',
      from: '27820001111',
    });
  });

  /**
   * The attestation that makes `apps/egress` safe to expose.
   *
   * Ingress is the only component that can honestly say this number wrote in — it just
   * verified the provider's signature over the body. The ticket it mints authorises a
   * reply to that sender and nobody else, so a compromised worker cannot turn egress into
   * a way of sending a tenant's data to an arbitrary phone number.
   */
  it('mints a reply ticket that authorises only the sender who wrote in', async () => {
    const payload = body(ONE_MESSAGE);
    await post(payload, { 'x-hub-signature-256': sign(payload) });

    const message = queued[0]?.message as { replyTicket: string } | undefined;
    expect(message?.replyTicket).toBeDefined();

    const target = {
      organisationId: 'org_1',
      provider: 'whatsapp',
      routeKey: 'pn-1',
      to: '27820001111',
    };
    expect(verifyReplyTicket(message?.replyTicket ?? '', target, TICKET_KEY).ok).toBe(true);
    // The point: it does not authorise anybody else.
    expect(
      verifyReplyTicket(message?.replyTicket ?? '', { ...target, to: '27999999999' }, TICKET_KEY)
        .ok,
    ).toBe(false);
  });

  /** Ordered per conversation, so a person's second message cannot be answered first. */
  it('groups on the sender within the channel', async () => {
    const payload = body(ONE_MESSAGE);
    await post(payload, { 'x-hub-signature-256': sign(payload) });
    expect(queued[0]?.groupId).toBe('tnt_1:chan:chan_support:27820001111');
  });

  /**
   * FIFO caps a deduplication id at 128 characters and a provider message id has no such
   * bound. A hash is always 64 hex characters; a truncated id would collide rather than
   * fail.
   */
  it('deduplicates on a hash that fits inside the FIFO limit', async () => {
    const payload = body(ONE_MESSAGE);
    await post(payload, { 'x-hub-signature-256': sign(payload) });

    const id = queued[0]?.deduplicationId ?? '';
    expect(id.length).toBeLessThanOrEqual(128);
    expect(id).toMatch(/^tnt_1:chan:[0-9a-f]{64}$/);
  });

  /**
   * A webhook still configured on a provider after its channel was deleted. 200, because
   * the alternative is the provider disabling the endpoint for every tenant on it.
   */
  it('answers 200 for an address it does not recognise', async () => {
    const payload = body(ONE_MESSAGE, 'pn-unknown');
    const response = await post(payload, { 'x-hub-signature-256': sign(payload) });

    expect(response.statusCode).toBe(200);
    expect(queued).toEqual([]);
  });

  it('answers 404 for a provider this deployment does not run', async () => {
    const app = await buildApp(context());
    const response = await app.inject({
      method: 'POST',
      url: '/webhooks/signal',
      headers: { 'content-type': 'application/json' },
      payload: '{}',
    });
    await app.close();
    // Not 200: nobody is retrying this, and a silent 200 on a misconfigured URL is how a
    // channel appears to work for a week without delivering anything.
    expect(response.statusCode).toBe(404);
  });

  /**
   * The other half of the same rule, and the reason the error handler distinguishes 4xx
   * from 5xx. A request this service cannot parse is the sender's problem and must be
   * said so; an unexpected fault inside this service is ours and is swallowed, because a
   * provider that receives a 5xx retries and then disables the endpoint for every tenant.
   */
  it('does not disguise a bad media type as success', async () => {
    const app = await buildApp(context());
    const response = await app.inject({
      method: 'POST',
      url: '/webhooks/whatsapp',
      headers: { 'content-type': 'text/xml' },
      payload: '<xml/>',
    });
    await app.close();
    expect(response.statusCode).toBe(415);
  });
});

describe('things that are not customer messages', () => {
  /** A read receipt treated as a message is a full agent run on the tenant's budget. */
  it('acks a delivery status callback without enqueueing', async () => {
    const payload = JSON.stringify({
      entry: [
        {
          changes: [
            { value: { metadata: { phone_number_id: 'pn-1' }, statuses: [{ status: 'read' }] } },
          ],
        },
      ],
    });
    const response = await post(payload, { 'x-hub-signature-256': sign(payload) });

    expect(response.statusCode).toBe(200);
    expect(queued).toEqual([]);
  });

  it('acks a body that is not JSON at all', async () => {
    const payload = 'not json';
    const response = await post(payload, { 'x-hub-signature-256': sign(payload) });
    expect(response.statusCode).toBe(200);
    expect(queued).toEqual([]);
  });
});

describe('rate limiting', () => {
  /**
   * Keyed on our address, and applied **after** verification — so it cannot be used by a
   * stranger to lock a tenant's channel out.
   */
  it('acks without enqueueing once an endpoint is over its limit', async () => {
    const payload = body(ONE_MESSAGE);
    const response = await post(
      payload,
      { 'x-hub-signature-256': sign(payload) },
      context({ limiter: { take: () => false } }),
    );

    expect(response.statusCode).toBe(200);
    expect(queued).toEqual([]);
  });
});

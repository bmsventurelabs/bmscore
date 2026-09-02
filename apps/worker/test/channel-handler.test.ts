/**
 * The channel path, against real DDL — migration 0011 as PostgreSQL actually accepted it.
 *
 * What this suite is really about is the **order** in `handleChannelMessage`. Every
 * refusal has to happen before an agent run starts, because a public channel is an
 * unauthenticated stranger spending a business's model budget. A test that only checked
 * "the right answer came back" would pass with all four guards removed.
 *
 * So the agent is a spy that records whether it ran at all, and most of the assertions
 * below are about it *not* having run.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '@bmscore/shared';
import {
  CreateCollectionSchema,
  MetadataCache,
  RecordEngine,
  SchemaManager,
  type Actor,
  type CollectionMetadata,
} from '@bmscore/records';
import type { ChannelMessage } from '@bmscore/events';
import { handleChannelMessage } from '../src/channel-handler.js';
import type { WorkerContext } from '../src/context.js';
import type { OutboundChannelMessage } from '../src/channel-sender.js';
import { createTestTenant, fakeControlPlane, type TestTenant } from './tenant-harness.js';

const actor: Actor = { type: 'system', id: 'test' };
const mutation = { actor, requestId: 'req_channels' };

let tenant: TestTenant;
let customers: CollectionMetadata;
let channelId: number;
let agentRuns: { threadId: string; note?: string; message: string }[] = [];
let sent: OutboundChannelMessage[] = [];

const CHANNEL_KEY = 'chan_test';

function workerContext(): WorkerContext {
  return {
    logger: createLogger({}, 'error', () => undefined),
    controlPlane: fakeControlPlane(tenant, 'active'),
    connections: tenant.connections,
    agents: {
      run: (options: { threadId: string; note?: string }, message: string) => {
        agentRuns.push({
          threadId: options.threadId,
          ...(options.note ? { note: options.note } : {}),
          message,
        });
        return Promise.resolve({
          text: 'Your invoice is paid.',
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          runId: 1,
        });
      },
    },
    channels: {
      send: (message: OutboundChannelMessage) => {
        sent.push(message);
        return Promise.resolve();
      },
    },
    region: 'af-south-1',
    stage: 'test',
  } as unknown as WorkerContext;
}

function inbound(overrides: Partial<ChannelMessage> = {}): ChannelMessage {
  return {
    type: 'channel_message',
    tenantId: tenant.runtime.tenantId,
    organisationId: tenant.runtime.organisationId,
    provider: 'whatsapp',
    channelKey: CHANNEL_KEY,
    from: '27820001111',
    text: 'Is invoice INV-1 paid?',
    providerMessageId: `wamid.${Math.random().toString(36).slice(2)}`,
    providerMessageHash: 'hash',
    // Minted by ingress and carried through unchanged. The worker cannot forge one, which
    // is what stops a compromised worker addressing a reply to anybody who did not write
    // in first.
    replyTicket: 'ticket-from-ingress',
    ...overrides,
  };
}

async function setPolicy(policy: 'linked' | 'public'): Promise<void> {
  await tenant.client.query(`UPDATE core.channels SET admission_policy = $1 WHERE id = $2`, [
    policy,
    channelId,
  ]);
}

beforeAll(async () => {
  tenant = await createTestTenant('channels');

  const metadata = new MetadataCache({ ttlMs: 1 });
  const schema = new SchemaManager({ connections: tenant.connections, metadata });
  const records = new RecordEngine({ connections: tenant.connections, metadata });

  customers = await schema.createCollection(
    tenant.scope,
    CreateCollectionSchema.parse({
      name: 'Customers',
      fields: [
        { name: 'Name', type: 'text', required: true },
        { name: 'Phone', type: 'text' },
      ],
    }),
    mutation,
  );

  // Written the way a person would type it into a spreadsheet — spaces, a plus, a
  // leading zero convention — where the provider will send `27820001111`.
  await records.createRecord(
    tenant.scope,
    customers.key,
    { [nameField()]: 'Thandi Mokoena', [phoneField()]: '+27 82 000 1111' },
    mutation,
  );

  const agent = await tenant.client.query<{ id: string }>(
    `INSERT INTO core.agents (workspace_id, key, name, status, is_enabled)
     VALUES ($1, 'finance', 'Finance Assistant', 'active', TRUE) RETURNING id::text AS id`,
    [tenant.scope.workspaceId],
  );

  const created = await tenant.client.query<{ id: string }>(
    `INSERT INTO core.channels
       (workspace_id, key, name, provider, route_key, agent_id, admission_policy,
        contact_collection_id, contact_field_id, published_at, per_sender_hourly_limit)
     VALUES ($1, $2, 'Support line', 'whatsapp', 'pn-1', $3, 'linked', $4, $5, now(), 5)
     RETURNING id::text AS id`,
    [
      tenant.scope.workspaceId,
      CHANNEL_KEY,
      Number(agent.rows[0]?.id),
      collectionId(),
      phoneFieldId(),
    ],
  );
  channelId = Number(created.rows[0]?.id);

  // The sealed outbound token. The worker reads this and hands it to egress without being
  // able to read it — it holds no KMS grant (§2.28) — so a channel with no credential row
  // records the reply and cannot deliver it, which is asserted below.
  await tenant.client.query(
    `INSERT INTO core.channel_credentials (provider, credential_ciphertext, credential_key_id)
     VALUES ('whatsapp', decode($1, 'base64'), 'local')`,
    [Buffer.from('sealed-token').toString('base64')],
  );

  function nameField() {
    return customers.fields.find((f) => f.name === 'Name')?.key ?? 'name';
  }
  function phoneField() {
    return customers.fields.find((f) => f.name === 'Phone')?.key ?? 'phone';
  }
  function collectionId() {
    return customers.id;
  }
  function phoneFieldId() {
    return customers.fields.find((f) => f.name === 'Phone')?.id ?? 0;
  }
}, 120_000);

afterAll(async () => {
  await tenant?.teardown();
});

beforeEach(async () => {
  agentRuns = [];
  sent = [];
  await tenant.client.query(`DELETE FROM core.channel_messages`);
  await tenant.client.query(`DELETE FROM core.channel_conversations`);
  // Threads are keyed on the conversation id, so clearing conversations alone would leave
  // one thread per test accumulating and make the assertion below meaningless.
  await tenant.client.query(`DELETE FROM core.agent_threads`);
  await setPolicy('linked');
});

describe('a message from an enrolled contact', () => {
  it('reaches the agent and the reply is handed to egress', async () => {
    await handleChannelMessage(workerContext(), inbound());

    expect(agentRuns).toHaveLength(1);
    expect(sent).toEqual([
      expect.objectContaining({
        provider: 'whatsapp',
        routeKey: 'pn-1',
        to: '27820001111',
        text: 'Your invoice is paid.',
        // Ciphertext, carried through. This process cannot read it.
        credential: Buffer.from('sealed-token').toString('base64'),
        replyTicket: 'ticket-from-ingress',
      }),
    ]);
  });

  /**
   * A channel published before its access token was stored.
   *
   * The turn still runs and the reply is still recorded — so the gap is visible in the
   * tenant's own data rather than only in a log — but nothing is delivered.
   */
  it('records the reply but delivers nothing when no credential is stored', async () => {
    await tenant.client.query(`DELETE FROM core.channel_credentials`);
    try {
      await handleChannelMessage(workerContext(), inbound());
      expect(agentRuns).toHaveLength(1);
      expect(sent).toEqual([]);
    } finally {
      await tenant.client.query(
        `INSERT INTO core.channel_credentials (provider, credential_ciphertext, credential_key_id)
         VALUES ('whatsapp', decode($1, 'base64'), 'local')`,
        [Buffer.from('sealed-token').toString('base64')],
      );
    }
  });

  /**
   * The contact is matched despite the number being stored as `+27 82 000 1111`. Refusing
   * to see that as the same person would make the `linked` policy unusable against data
   * anybody actually has.
   */
  it('resolves the contact and passes it as orientation, not authorisation', async () => {
    await handleChannelMessage(workerContext(), inbound());

    const note = agentRuns[0]?.note ?? '';
    expect(note).toContain('Thandi Mokoena');
    expect(note).toContain('not proof of who is typing');
    expect(note).toContain('grants nothing');
  });

  /**
   * `requireOwnedThread` matches on `created_by = <user id>`, so a thread created by a
   * channel never matches and a customer's conversation stays out of every staff thread
   * list. Asserted rather than left to be discovered.
   */
  it('creates a thread owned by the channel, never by a person', async () => {
    await handleChannelMessage(workerContext(), inbound());

    const threads = await tenant.client.query<{ created_by: string }>(
      `SELECT created_by FROM core.agent_threads`,
    );
    expect(threads.rows).toEqual([{ created_by: `channel:${CHANNEL_KEY}` }]);
  });

  it('records both directions of the exchange', async () => {
    await handleChannelMessage(workerContext(), inbound());

    const messages = await tenant.client.query<{ direction: string; body: string }>(
      `SELECT direction, body FROM core.channel_messages ORDER BY id`,
    );
    expect(messages.rows.map((r) => r.direction)).toEqual(['inbound', 'outbound']);
  });
});

describe('admission', () => {
  /** The headline acceptance criterion: refused, and **no agent run starts**. */
  it('refuses an unenrolled sender on a linked channel before any agent run', async () => {
    await handleChannelMessage(workerContext(), inbound({ from: '27999999999' }));

    expect(agentRuns).toEqual([]);
    expect(sent).toEqual([]);

    const refused = await tenant.client.query<{ refused_reason: string }>(
      `SELECT refused_reason FROM core.channel_messages WHERE direction = 'inbound'`,
    );
    expect(refused.rows[0]?.refused_reason).toBe('sender is not a linked contact');
  });

  it('admits an unknown sender on a public channel', async () => {
    await setPolicy('public');
    await handleChannelMessage(workerContext(), inbound({ from: '27999999999' }));
    expect(agentRuns).toHaveLength(1);
  });

  it('does not answer an unpublished channel', async () => {
    await tenant.client.query(`UPDATE core.channels SET published_at = NULL WHERE id = $1`, [
      channelId,
    ]);
    await handleChannelMessage(workerContext(), inbound());
    expect(agentRuns).toEqual([]);
    await tenant.client.query(`UPDATE core.channels SET published_at = now() WHERE id = $1`, [
      channelId,
    ]);
  });

  it('ignores a message for a channel that has been deleted', async () => {
    await handleChannelMessage(workerContext(), inbound({ channelKey: 'chan_gone' }));
    expect(agentRuns).toEqual([]);
  });
});

describe('deduplication', () => {
  /**
   * The real guard, and the reason it is a unique index rather than the queue's dedup
   * window: SQS FIFO deduplicates for five minutes and Meta retries for about thirty.
   */
  it('answers a redelivered message exactly once', async () => {
    const message = inbound();
    await handleChannelMessage(workerContext(), message);
    await handleChannelMessage(workerContext(), message);

    expect(agentRuns).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });
});

describe('rate limiting', () => {
  /**
   * Per sender, in the tenant's database rather than in task memory (§2.23) — so the
   * limit is one number however many workers are running, which is the same argument
   * §2.22 makes for `TenantExecutionPolicy`.
   */
  it('stops a sender who exceeds the channel limit, without running the agent', async () => {
    await setPolicy('public');

    // The channel's limit is 5.
    for (let i = 0; i < 6; i += 1) {
      await handleChannelMessage(workerContext(), inbound());
    }
    expect(agentRuns).toHaveLength(5);

    const refused = await tenant.client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM core.channel_messages
        WHERE refused_reason = 'rate limit exceeded for this sender'`,
    );
    expect(Number(refused.rows[0]?.count)).toBe(1);
  });

  it('limits per sender, not per channel', async () => {
    await setPolicy('public');
    for (let i = 0; i < 6; i += 1) {
      await handleChannelMessage(workerContext(), inbound());
    }
    agentRuns = [];
    // A different person is unaffected by the first sender's flood.
    await handleChannelMessage(workerContext(), inbound({ from: '27820002222' }));
    expect(agentRuns).toHaveLength(1);
  });
});

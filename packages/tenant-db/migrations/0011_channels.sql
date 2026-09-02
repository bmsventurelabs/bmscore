-- Customer-facing channels: WhatsApp today, Slack and Telegram as adapters (§2.29).
--
-- A channel is a new *caller* of an existing agent — not a new kind of agent, and not a
-- new permission axis. That is the whole design, and this schema is shaped by it.
--
-- ## Admission is not authorisation
--
-- `admission_policy` decides who may **spend the tenant's tokens**: `linked` requires the
-- sender to match a contact, `public` does not. It does not decide what the agent may
-- *do*. The actor for every downstream action is `{ type: 'channel', id: 'channel:<key>' }`
-- — never the matched person, because a phone number is not a login (invariant 3).
--
-- So `public` and `linked` channels have **identical blast radius**: the agent's existing
-- collection, workflow and connector grants bound both, and neither can exceed them. That
-- is why there is no `channel_permissions` table here and why there must never be one. A
-- second grant axis attached to the caller would be a way to give a channel more reach
-- than the agent it calls, which is precisely the laundering §28 exists to prevent.
--
-- What a public channel does need is a publish gate, which is `published_at` plus
-- `grants_acknowledged_at`: making a channel public requires an admin to look at that
-- agent's current grants and say so.
--
-- ## Why admission is decided here and not at the edge
--
-- `apps/ingress` has no tenant database — by design; it holds three IAM grants and no
-- pool. Matching a sender against `Customers.phone` is a query against a tenant's own
-- collection, so ingress cannot pre-filter and must forward everything signature-valid.
-- The refusal happens in the worker, before an agent run starts.
--
-- ## workspace_id is carried directly
--
-- These are top-level tables, so they follow 0006/0007's first tier — `collections`,
-- `agents`, `workflows`, `agent_threads` all carry `workspace_id` directly. The contrast
-- is 0010's permission table, which reaches its workspace through `agent_id` and
-- deliberately does not denormalise.

-- Up Migration

CREATE TABLE core.channels (
  id                BIGSERIAL PRIMARY KEY,
  workspace_id      BIGINT NOT NULL REFERENCES core.workspaces(id) ON DELETE RESTRICT,
  key               TEXT NOT NULL,
  name              TEXT NOT NULL,
  provider          TEXT NOT NULL,
  -- OUR address on the provider: a WhatsApp phone_number_id, a Slack team:app pair.
  -- Never a customer's address. It is what `channel-endpoints` in the control plane is
  -- keyed on, and the two must agree.
  route_key         TEXT NOT NULL,
  agent_id          BIGINT NOT NULL REFERENCES core.agents(id) ON DELETE RESTRICT,
  admission_policy  TEXT NOT NULL DEFAULT 'linked'
                      CHECK (admission_policy IN ('linked', 'public')),
  -- For a `linked` channel: where to look a sender up. Null means organisation members
  -- only. A collection reference rather than a copied list, so revoking someone's contact
  -- record revokes their access with it.
  contact_collection_id BIGINT REFERENCES core.collections(id) ON DELETE SET NULL,
  contact_field_id      BIGINT REFERENCES core.fields(id) ON DELETE SET NULL,
  -- Unpublished channels accept nothing. A channel is live only once somebody has looked
  -- at the agent's grants and published it deliberately.
  published_at      TIMESTAMPTZ,
  grants_acknowledged_at TIMESTAMPTZ,
  grants_acknowledged_by TEXT,
  -- Per-sender ceiling over a rolling hour, enforced in the worker where the tenant
  -- database is (§2.22) rather than in the per-task in-process limiter (§2.23), whose
  -- counters multiply by task count. A public channel is an unauthenticated stranger
  -- spending somebody's model budget.
  per_sender_hourly_limit INTEGER NOT NULL DEFAULT 20 CHECK (per_sender_hourly_limit > 0),
  created_by        TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, key),
  -- One channel per address per tenant. Two channels claiming the same WhatsApp number
  -- would make routing ambiguous, and the control-plane row can only point at one.
  UNIQUE (provider, route_key)
);

CREATE INDEX channels_agent_idx ON core.channels (agent_id);

-- One person's ongoing conversation on one channel.
--
-- Separate from `core.agent_threads` rather than replacing it: a thread is keyed on an
-- `external_thread_id` the *client* supplies and is owned by a user, and a customer on
-- WhatsApp is neither. The conversation row holds the mapping, and the thread it points
-- at carries `created_by = 'channel:<key>'`.
--
-- A consequence worth deciding rather than discovering: `requireOwnedThread` matches on
-- `created_by = <user id>`, so a channel thread never matches and a customer's
-- conversation does not appear in anybody's thread list. That is the intended reading —
-- these are not staff conversations — and the channel UI reads them from here instead.
CREATE TABLE core.channel_conversations (
  id                BIGSERIAL PRIMARY KEY,
  workspace_id      BIGINT NOT NULL REFERENCES core.workspaces(id) ON DELETE RESTRICT,
  channel_id        BIGINT NOT NULL REFERENCES core.channels(id) ON DELETE CASCADE,
  -- The sender's provider-side address. Personal data, in a tenant database, where
  -- §2.25's erasure machinery can reach it — which is exactly why it is not in the
  -- control plane.
  sender            TEXT NOT NULL,
  -- Resolved at admission for a `linked` channel: which contact record matched. Used as
  -- *orientation* in the system prompt and never as authorisation.
  contact_record_id TEXT,
  contact_label     TEXT,
  agent_thread_id   BIGINT REFERENCES core.agent_threads(id) ON DELETE SET NULL,
  provider_thread_id TEXT,
  last_inbound_at   TIMESTAMPTZ,
  last_outbound_at  TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (channel_id, sender)
);

CREATE INDEX channel_conversations_recent_idx
  ON core.channel_conversations (channel_id, last_inbound_at DESC);

-- Every message in or out, and the deduplication guard.
--
-- `UNIQUE (channel_id, provider_message_id)` is the real protection against a redelivered
-- webhook, not the queue's deduplication window: SQS FIFO deduplicates for five minutes
-- and Meta retries for about thirty. Insert `ON CONFLICT DO NOTHING` before starting an
-- agent run, and a retry costs a no-op rather than a second answer and a second bill.
CREATE TABLE core.channel_messages (
  id                BIGSERIAL PRIMARY KEY,
  workspace_id      BIGINT NOT NULL REFERENCES core.workspaces(id) ON DELETE RESTRICT,
  channel_id        BIGINT NOT NULL REFERENCES core.channels(id) ON DELETE CASCADE,
  conversation_id   BIGINT REFERENCES core.channel_conversations(id) ON DELETE CASCADE,
  direction         TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  -- Null for outbound: the provider's id for our own reply is not what we deduplicate on.
  provider_message_id TEXT,
  sender            TEXT NOT NULL,
  body              TEXT NOT NULL,
  -- Why an inbound message was not answered, when it was not. Null means it was.
  refused_reason    TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX channel_messages_provider_idx
  ON core.channel_messages (channel_id, provider_message_id)
  WHERE provider_message_id IS NOT NULL;

-- The per-sender rate check counts inbound rows in a rolling window, so it reads this
-- index rather than scanning a busy channel's history.
CREATE INDEX channel_messages_rate_idx
  ON core.channel_messages (channel_id, sender, created_at DESC);

-- Down Migration

DROP INDEX IF EXISTS core.channel_messages_rate_idx;
DROP INDEX IF EXISTS core.channel_messages_provider_idx;
DROP TABLE IF EXISTS core.channel_messages;

DROP INDEX IF EXISTS core.channel_conversations_recent_idx;
DROP TABLE IF EXISTS core.channel_conversations;

DROP INDEX IF EXISTS core.channels_agent_idx;
DROP TABLE IF EXISTS core.channels;

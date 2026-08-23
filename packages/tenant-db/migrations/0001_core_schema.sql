-- Tenant base schema (plan.md §12, lines 533-589).
--
-- Every tenant's Aurora database carries three schemas:
--   core      — platform tables listed at lines 546-571
--   data      — dynamically generated business tables (Phase 2 creates these)
--   langgraph — created by the official LangGraph Postgres checkpointer (Phase 3/4);
--               plan.md line 588 forbids hand-writing its internal schema, so this
--               migration only creates the empty namespace for it to own.
--
-- The core tables are created in full here because Phase 1's acceptance criterion is
-- that tenant migrations run. Their application logic arrives in later phases; the
-- tables being empty until then is expected.

-- Up Migration

CREATE SCHEMA IF NOT EXISTS core;
CREATE SCHEMA IF NOT EXISTS data;
CREATE SCHEMA IF NOT EXISTS langgraph;

-- ---------------------------------------------------------------------------
-- System of record definitions (Phase 2)
-- ---------------------------------------------------------------------------

CREATE TABLE core.collections (
  id                BIGSERIAL PRIMARY KEY,
  key               TEXT NOT NULL UNIQUE,
  name              TEXT NOT NULL,
  description       TEXT,
  -- Physical table backing this collection in the `data` schema, e.g. collection_101.
  physical_table    TEXT NOT NULL UNIQUE,
  is_system         BOOLEAN NOT NULL DEFAULT FALSE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE core.fields (
  id                BIGSERIAL PRIMARY KEY,
  collection_id     BIGINT NOT NULL REFERENCES core.collections(id) ON DELETE CASCADE,
  key               TEXT NOT NULL,
  name              TEXT NOT NULL,
  field_type        TEXT NOT NULL,
  -- Physical column in the collection's backing table. Real columns, not EAV
  -- (plan.md lines 606-612).
  physical_column   TEXT NOT NULL,
  is_required       BOOLEAN NOT NULL DEFAULT FALSE,
  is_unique         BOOLEAN NOT NULL DEFAULT FALSE,
  options           JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- For relationship fields.
  related_collection_id BIGINT REFERENCES core.collections(id) ON DELETE SET NULL,
  position          INTEGER NOT NULL DEFAULT 0,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (collection_id, key),
  UNIQUE (collection_id, physical_column)
);

CREATE TABLE core.views (
  id                BIGSERIAL PRIMARY KEY,
  collection_id     BIGINT NOT NULL REFERENCES core.collections(id) ON DELETE CASCADE,
  key               TEXT NOT NULL,
  name              TEXT NOT NULL,
  view_type         TEXT NOT NULL DEFAULT 'grid',
  definition        JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (collection_id, key)
);

-- ---------------------------------------------------------------------------
-- Agents (Phase 3)
-- ---------------------------------------------------------------------------

CREATE TABLE core.agents (
  id                BIGSERIAL PRIMARY KEY,
  key               TEXT NOT NULL UNIQUE,
  name              TEXT NOT NULL,
  description       TEXT,
  is_enabled        BOOLEAN NOT NULL DEFAULT TRUE,
  current_version   INTEGER,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE core.agent_versions (
  id                BIGSERIAL PRIMARY KEY,
  agent_id          BIGINT NOT NULL REFERENCES core.agents(id) ON DELETE CASCADE,
  version           INTEGER NOT NULL,
  model             TEXT NOT NULL,
  system_prompt     TEXT NOT NULL,
  config            JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by        TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (agent_id, version)
);

-- Grants are per collection: an agent reaches exactly what it was given and nothing
-- else (plan.md line 2087).
CREATE TABLE core.agent_collection_permissions (
  id                BIGSERIAL PRIMARY KEY,
  agent_id          BIGINT NOT NULL REFERENCES core.agents(id) ON DELETE CASCADE,
  collection_id     BIGINT NOT NULL REFERENCES core.collections(id) ON DELETE CASCADE,
  can_read          BOOLEAN NOT NULL DEFAULT FALSE,
  can_create        BOOLEAN NOT NULL DEFAULT FALSE,
  can_update        BOOLEAN NOT NULL DEFAULT FALSE,
  can_delete        BOOLEAN NOT NULL DEFAULT FALSE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (agent_id, collection_id)
);

CREATE TABLE core.agent_threads (
  id                BIGSERIAL PRIMARY KEY,
  agent_id          BIGINT NOT NULL REFERENCES core.agents(id) ON DELETE CASCADE,
  external_thread_id TEXT NOT NULL UNIQUE,
  created_by        TEXT,
  title             TEXT,
  status            TEXT NOT NULL DEFAULT 'open',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Workflows (Phase 4)
-- ---------------------------------------------------------------------------

CREATE TABLE core.workflows (
  id                BIGSERIAL PRIMARY KEY,
  key               TEXT NOT NULL UNIQUE,
  name              TEXT NOT NULL,
  description       TEXT,
  is_enabled        BOOLEAN NOT NULL DEFAULT TRUE,
  current_version   INTEGER,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE core.workflow_versions (
  id                BIGSERIAL PRIMARY KEY,
  workflow_id       BIGINT NOT NULL REFERENCES core.workflows(id) ON DELETE CASCADE,
  version           INTEGER NOT NULL,
  definition        JSONB NOT NULL,
  created_by        TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workflow_id, version)
);

CREATE TABLE core.workflow_triggers (
  id                BIGSERIAL PRIMARY KEY,
  workflow_id       BIGINT NOT NULL REFERENCES core.workflows(id) ON DELETE CASCADE,
  trigger_type      TEXT NOT NULL,
  config            JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_enabled        BOOLEAN NOT NULL DEFAULT TRUE,
  -- EventBridge Scheduler schedule name, for scheduled triggers.
  external_id       TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE core.workflow_runs (
  id                BIGSERIAL PRIMARY KEY,
  workflow_id       BIGINT NOT NULL REFERENCES core.workflows(id) ON DELETE CASCADE,
  workflow_version  INTEGER NOT NULL,
  -- LangGraph thread this run is checkpointed under.
  thread_id         TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'running',
  trigger_type      TEXT,
  input             JSONB,
  output            JSONB,
  error             TEXT,
  started_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at       TIMESTAMPTZ
);

CREATE INDEX workflow_runs_workflow_started_idx
  ON core.workflow_runs (workflow_id, started_at DESC);
CREATE INDEX workflow_runs_status_idx
  ON core.workflow_runs (status) WHERE status = 'running';

-- Long-running waits: a workflow parked until a timer fires or a signal arrives
-- (plan.md line 24).
CREATE TABLE core.workflow_waits (
  id                BIGSERIAL PRIMARY KEY,
  workflow_run_id   BIGINT NOT NULL REFERENCES core.workflow_runs(id) ON DELETE CASCADE,
  wait_type         TEXT NOT NULL,
  wait_key          TEXT,
  resume_at         TIMESTAMPTZ,
  status            TEXT NOT NULL DEFAULT 'waiting',
  payload           JSONB,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at       TIMESTAMPTZ
);

CREATE INDEX workflow_waits_due_idx
  ON core.workflow_waits (resume_at) WHERE status = 'waiting';

CREATE TABLE core.approvals (
  id                BIGSERIAL PRIMARY KEY,
  workflow_run_id   BIGINT REFERENCES core.workflow_runs(id) ON DELETE CASCADE,
  title             TEXT NOT NULL,
  description       TEXT,
  status            TEXT NOT NULL DEFAULT 'pending',
  requested_by      TEXT,
  decided_by        TEXT,
  decision_note     TEXT,
  payload           JSONB,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at        TIMESTAMPTZ
);

CREATE INDEX approvals_pending_idx ON core.approvals (created_at DESC) WHERE status = 'pending';

-- ---------------------------------------------------------------------------
-- Platform bookkeeping
-- ---------------------------------------------------------------------------

-- Indexes the platform created on behalf of a collection, tracked so they can be
-- reconciled when fields change.
CREATE TABLE core.managed_indexes (
  id                BIGSERIAL PRIMARY KEY,
  collection_id     BIGINT NOT NULL REFERENCES core.collections(id) ON DELETE CASCADE,
  index_name        TEXT NOT NULL UNIQUE,
  definition        TEXT NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE core.file_objects (
  id                BIGSERIAL PRIMARY KEY,
  -- Key within the tenant's own S3 bucket; the bucket itself is per tenant
  -- (plan.md line 108), so cross-tenant file access is impossible by construction.
  s3_key            TEXT NOT NULL UNIQUE,
  file_name         TEXT NOT NULL,
  content_type      TEXT,
  size_bytes        BIGINT,
  checksum          TEXT,
  collection_id     BIGINT REFERENCES core.collections(id) ON DELETE SET NULL,
  record_id         BIGINT,
  uploaded_by       TEXT,
  status            TEXT NOT NULL DEFAULT 'pending',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Transactional outbox: domain events are committed with the data change that
-- produced them, then relayed to SQS by the worker (Phase 4).
CREATE TABLE core.outbox (
  id                BIGSERIAL PRIMARY KEY,
  event_type        TEXT NOT NULL,
  payload           JSONB NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending',
  attempts          INTEGER NOT NULL DEFAULT 0,
  last_error        TEXT,
  available_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at      TIMESTAMPTZ
);

CREATE INDEX outbox_pending_idx
  ON core.outbox (available_at) WHERE status = 'pending';

CREATE TABLE core.audit_events (
  id                BIGSERIAL PRIMARY KEY,
  actor_type        TEXT NOT NULL,
  actor_id          TEXT,
  action            TEXT NOT NULL,
  resource_type     TEXT,
  resource_id       TEXT,
  metadata          JSONB NOT NULL DEFAULT '{}'::jsonb,
  request_id        TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX audit_events_created_idx ON core.audit_events (created_at DESC);
CREATE INDEX audit_events_resource_idx ON core.audit_events (resource_type, resource_id);

-- Down Migration

DROP SCHEMA IF EXISTS langgraph CASCADE;
DROP SCHEMA IF EXISTS data CASCADE;
DROP SCHEMA IF EXISTS core CASCADE;

-- The third agent permission axis: which connector operations an agent may perform.
--
-- §28 lines 1236-1245 require every tool invocation to verify "tenant, user, agent,
-- collection, permission". Connectors have the same shape of problem 0005 solved for
-- workflows and solved it the same way: `list_invoices` on Xero has **no collection** to
-- verify against, so `core.agent_collection_permissions` cannot express it, and without
-- a table of its own a connector tool would either be ungated or unreachable.
--
-- Ungated is not survivable here in a way it was not even for workflows. A workflow
-- writes inside the tenant's own database, where the blast radius is the tenant's own
-- data. A connector reaches **out of the platform entirely** — into the accounting
-- system the business runs on — and Stage 15 puts a stranger on WhatsApp in front of the
-- same agent. Deny by default is the only defensible starting position.
--
-- ## Why the grain is (agent, connector, operation) and not (agent, connector)
--
-- A connector is not one privilege. Granting an agent "Xero" would grant reading
-- invoices and creating contacts together, and the second is a write into the customer's
-- accounting system. Worse, it would be a *standing* grant: an operation added to the
-- adapter next month would inherit a grant made today, which is the same trap the MCP
-- work later avoids by pinning grants to a schema hash. One row per operation means a
-- new operation starts unreachable, as it must.
--
-- `action` ('read' | 'write') is carried on the row rather than looked up from the
-- descriptor. That is a deliberate denormalisation and it earns its place: the audit
-- trail and the permission grid both need to say what was granted at the time it was
-- granted, and an adapter that later reclassifies an operation must not silently rewrite
-- history. It is validated against the descriptor at write time.
--
-- ## No `workspace_id` column, deliberately
--
-- 0006 states the rule: tables that reach a workspace through a parent are left alone —
-- `agent_versions` and both agent permission tables via `agent_id`. Denormalising would
-- add a second place for the same fact to be wrong. This table reaches its workspace the
-- same way, through `agent_id`, and is treated the same way.
--
-- ## Not intersected with the reachable set, and why that is not an omission
--
-- Collection grants are intersected with `scope.reachable` at *run* time
-- (`permissions.ts`), because a collection can be shared across workspaces and a share
-- can be revoked after a grant is written. Connectors are not shareable — a connection
-- belongs to the organisation and is used from the workspace that holds the agent — so
-- there is no ceiling to intersect against. The guard is a workspace-scoped check at
-- write time, exactly as `setWorkflowPermissions` does. This mirrors the workflow axis,
-- not the collection one, and that choice is the reason there is no join to `collections`
-- in the loader.

-- Up Migration

-- Which connector operations an agent may perform (§2.28). Deny by default, exactly like
-- `core.agent_collection_permissions` and `core.agent_workflow_permissions`: an
-- operation with no grant row is unreachable, so adding an operation to an adapter never
-- widens an existing agent's reach.
CREATE TABLE core.agent_connector_permissions (
  id                BIGSERIAL PRIMARY KEY,
  agent_id          BIGINT NOT NULL REFERENCES core.agents(id) ON DELETE CASCADE,
  -- The platform's own connector key ('xero'), never a vendor identifier or a URL.
  connector_key     TEXT NOT NULL,
  operation_key     TEXT NOT NULL,
  -- Recorded, not inferred. See the header.
  action            TEXT NOT NULL CHECK (action IN ('read', 'write')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (agent_id, connector_key, operation_key)
);

-- "Which agents may touch Xero at all?" is the question an admin asks when a connection
-- is being revoked, and it is asked across agents rather than within one.
CREATE INDEX agent_connector_permissions_connector_idx
  ON core.agent_connector_permissions (connector_key);

-- Which connectors this organisation has authorised, and by whom.
--
-- The credential itself is **not here and must never be**: it lives in Secrets Manager
-- under `bmscore/<stage>/connector/<organisationId>/<provider>`, reachable only by
-- `apps/egress` (§2.28). This table holds the fact of the connection so the UI can render
-- it, an admin can revoke it, and the audit trail can name it — nothing that would let a
-- reader of this database call the provider.
CREATE TABLE core.connector_connections (
  id                BIGSERIAL PRIMARY KEY,
  connector_key     TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'connected'
                      CHECK (status IN ('connected', 'revoked', 'error')),
  -- The provider's own account identifier and display name, for "connected to which
  -- Xero organisation?" — which is the first thing anyone asks and the one thing a
  -- connection page is useless without.
  remote_id         TEXT,
  remote_name       TEXT,
  connected_by      TEXT,
  connected_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at        TIMESTAMPTZ,
  last_error        TEXT,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- One live connection per provider per organisation. A revoked row is kept for the
  -- audit trail, so the constraint is partial rather than a plain UNIQUE.
  CONSTRAINT connector_connections_key_check CHECK (length(connector_key) > 0)
);

CREATE UNIQUE INDEX connector_connections_live_idx
  ON core.connector_connections (connector_key)
  WHERE status <> 'revoked';

-- The one-time state of an OAuth authorisation in flight.
--
-- The `state` parameter is the only thing standing between a connect flow and a mix-up
-- attack: without it, a callback carrying somebody else's authorisation code would be
-- exchanged and stored against this organisation. It is therefore a random token this
-- platform issued, consumed exactly once, and never a value derived from the request.
--
-- It lives in the tenant database rather than in a cookie because the callback may land
-- on a different task than the one that started the flow, and because a row can be
-- *deleted* on use — a signed cookie can only be asked to expire, which makes replay a
-- question of clock skew rather than of state.
CREATE TABLE core.connector_oauth_states (
  state             TEXT PRIMARY KEY,
  connector_key     TEXT NOT NULL,
  redirect_uri      TEXT NOT NULL,
  created_by        TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Short. A person is clicking through a consent screen, not leaving it for a day.
  expires_at        TIMESTAMPTZ NOT NULL DEFAULT now() + INTERVAL '15 minutes'
);

-- Nothing sweeps this table on a schedule; the callback deletes the row it consumed, and
-- an abandoned flow leaves one short row that the expiry check ignores.
CREATE INDEX connector_oauth_states_expiry_idx ON core.connector_oauth_states (expires_at);

-- Down Migration

DROP INDEX IF EXISTS core.connector_oauth_states_expiry_idx;
DROP TABLE IF EXISTS core.connector_oauth_states;

DROP INDEX IF EXISTS core.connector_connections_live_idx;
DROP TABLE IF EXISTS core.connector_connections;

DROP INDEX IF EXISTS core.agent_connector_permissions_connector_idx;
DROP TABLE IF EXISTS core.agent_connector_permissions;

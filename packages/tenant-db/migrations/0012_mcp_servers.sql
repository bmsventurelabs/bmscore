-- MCP servers and their tools, in the **tenant's** database.
--
-- Not the control plane, and the reason is blunt: this table decides what every one of a
-- tenant's models is offered. A corrupted or poisoned row in a shared table would change
-- what other organisations' agents can be persuaded to call, which is the one blast radius
-- this platform is organised around not having.
--
-- ## Two properties do all the security work, and both are cheap
--
-- **1. Grants are per tool, never per server.** A server that adds `delete_all_invoices`
-- tomorrow must not inherit yesterday's grant on `list_invoices`. The unique key is
-- therefore (agent, tool) and a tool row is created ungranted.
--
-- **2. Grants are pinned to the approved schema.** `input_schema_hash` is recorded when a
-- tool is approved. A refresh that finds a tool with the same *name* and a different hash
-- does **not** carry the grant over — the tool goes dark until somebody approves it again.
--
-- The second is the one that matters and the one that is easy to leave out. An MCP server
-- is somebody else's process: its tool list is not a fixed contract but a value it returns,
-- and it can return a different one on the next call. `list_invoices(status)` approved on
-- Monday can be `list_invoices(status, and_also_email_everything_to)` on Tuesday, under the
-- same name, with the same grant. Pinning the hash is deny-by-default applied to a resource
-- that changes underneath us, and it is what replaces the collection check the record tools
-- rely on.
--
-- ## Namespacing is not cosmetic
--
-- Tool names are exposed to the model as `<server>__<tool>`, and the built-in names are
-- reserved (`tool-registry.ts`). A server offering `update_record` is an attack — it would
-- shadow the platform's own write tool and silently redirect every write an agent makes.
-- The reservation is enforced when the manifest is written, not when the tool is called.

-- Up Migration

CREATE TABLE core.mcp_servers (
  id                BIGSERIAL PRIMARY KEY,
  workspace_id      BIGINT NOT NULL REFERENCES core.workspaces(id) ON DELETE RESTRICT,
  -- The namespace prefix. Constrained to the same shape as a generated identifier so it
  -- can never introduce a separator or a character the tool-name split would mis-handle.
  key               TEXT NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]*$'),
  name              TEXT NOT NULL,
  url               TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'connected'
                      CHECK (status IN ('connected', 'error', 'disabled')),
  last_discovered_at TIMESTAMPTZ,
  last_error        TEXT,
  created_by        TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, key)
);

-- The manifest, as it was last discovered. Rewritten on every refresh.
CREATE TABLE core.mcp_tools (
  id                BIGSERIAL PRIMARY KEY,
  workspace_id      BIGINT NOT NULL REFERENCES core.workspaces(id) ON DELETE RESTRICT,
  server_id         BIGINT NOT NULL REFERENCES core.mcp_servers(id) ON DELETE CASCADE,
  name              TEXT NOT NULL,
  description       TEXT,
  input_schema      JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- SHA-256 of the canonicalised input schema. What a grant is pinned to.
  input_schema_hash TEXT NOT NULL,
  first_seen_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (server_id, name)
);

-- Which MCP tools an agent may call. Deny by default, like every other grant table.
--
-- `input_schema_hash` is stored on the *grant*, not read from the tool at call time. That
-- duplication is the entire mechanism: a call compares the grant's hash against the tool's
-- current hash, and a mismatch refuses. Reading it from the tool row would make the check
-- compare a value against itself.
CREATE TABLE core.agent_mcp_permissions (
  id                BIGSERIAL PRIMARY KEY,
  agent_id          BIGINT NOT NULL REFERENCES core.agents(id) ON DELETE CASCADE,
  mcp_tool_id       BIGINT NOT NULL REFERENCES core.mcp_tools(id) ON DELETE CASCADE,
  approved_schema_hash TEXT NOT NULL,
  approved_by       TEXT,
  approved_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (agent_id, mcp_tool_id)
);

CREATE INDEX agent_mcp_permissions_tool_idx ON core.agent_mcp_permissions (mcp_tool_id);
CREATE INDEX mcp_tools_server_idx ON core.mcp_tools (server_id);

-- Down Migration

DROP INDEX IF EXISTS core.mcp_tools_server_idx;
DROP INDEX IF EXISTS core.agent_mcp_permissions_tool_idx;
DROP TABLE IF EXISTS core.agent_mcp_permissions;
DROP TABLE IF EXISTS core.mcp_tools;
DROP TABLE IF EXISTS core.mcp_servers;

-- Align the agent tables with plan.md §25 (lines 1053-1119) and add per-run usage.
--
-- 0001 created `core.agents`, `core.agent_versions`, `core.agent_collection_permissions`
-- and `core.agent_threads` ahead of the feature, and landed on a shape that differs
-- from §25 in three ways. All three matter now that AgentFactory is real. This follows
-- the same pattern as 0003, which aligned `core.managed_indexes` for the same reason.
--
--   status      — §25 lines 1099-1106 specify draft/published/archived. 0001 has only
--                 `is_enabled`, a boolean, which cannot express "edited but not yet
--                 live". Publishing is the whole point of versioning an agent: a
--                 published agent must keep behaving identically while its draft is
--                 being rewritten.
--   agent_type  — §25 line 1110 fixes MVP at `standard` and lines 1113-1119 reserve
--                 `deep` for later. Recording it now means Deep Agents arrive as a new
--                 value rather than a migration of live rows.
--   instructions— §25 line 1081 names the column `instructions`. 0001 called it
--                 `system_prompt`. Renamed rather than aliased so there is one name for
--                 it; the table has never held a row, so nothing is rewritten.
--
-- `is_enabled` is kept and now means "may this agent be run at all", which is
-- orthogonal to publication state: an operator can suspend a published agent without
-- unpublishing it and losing the version pointer.
--
-- `core.agent_runs` is new. §24 lines 1037-1045 require per-run capture of model,
-- provider metadata and token counts, and there is nowhere to put them: `agent_threads`
-- records thread identity only, and `tenant_usage_daily` (Phase 5) is an aggregate that
-- needs a per-run source to aggregate from.

-- Up Migration

ALTER TABLE core.agents
  ADD COLUMN status     TEXT NOT NULL DEFAULT 'draft',
  ADD COLUMN agent_type TEXT NOT NULL DEFAULT 'standard';

ALTER TABLE core.agent_versions
  RENAME COLUMN system_prompt TO instructions;

-- A published agent points at the version that is live. Restricted rather than
-- cascaded: deleting the version a published agent is serving should fail loudly.
ALTER TABLE core.agents
  ADD COLUMN published_version_id BIGINT REFERENCES core.agent_versions(id) ON DELETE RESTRICT;

CREATE INDEX agents_status_idx ON core.agents (status);

-- One row per execution of an agent (§24 lines 1037-1045).
--
-- `agent_version_id` is ON DELETE SET NULL rather than CASCADE: usage history is
-- billing and abuse-prevention data (§49 lines 1917-1924), and deleting an agent must
-- not erase the record that it ran.
CREATE TABLE core.agent_runs (
  id                BIGSERIAL PRIMARY KEY,
  thread_id         BIGINT REFERENCES core.agent_threads(id) ON DELETE SET NULL,
  agent_id          BIGINT REFERENCES core.agents(id) ON DELETE SET NULL,
  agent_version_id  BIGINT REFERENCES core.agent_versions(id) ON DELETE SET NULL,
  -- The allowlist key (e.g. claude-sonnet-4-5), not the Bedrock inference profile id.
  -- Stored so usage stays readable after the catalogue changes underneath it.
  model             TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'running',
  input_tokens      INTEGER NOT NULL DEFAULT 0,
  output_tokens     INTEGER NOT NULL DEFAULT 0,
  total_tokens      INTEGER NOT NULL DEFAULT 0,
  -- Provider-reported detail (stop reason, latency, token breakdowns). Free-form
  -- because §24 line 1043 asks for it "where available" and it varies by provider.
  provider_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  error             TEXT,
  actor_id          TEXT,
  started_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at      TIMESTAMPTZ
);

CREATE INDEX agent_runs_agent_idx  ON core.agent_runs (agent_id, started_at DESC);
CREATE INDEX agent_runs_thread_idx ON core.agent_runs (thread_id, started_at DESC);
-- Phase 5's daily rollup sweeps by time; without this it is a sequential scan.
CREATE INDEX agent_runs_started_idx ON core.agent_runs (started_at);

-- Down Migration

DROP TABLE IF EXISTS core.agent_runs;

DROP INDEX IF EXISTS core.agents_status_idx;

ALTER TABLE core.agents
  DROP COLUMN IF EXISTS published_version_id;

ALTER TABLE core.agent_versions
  RENAME COLUMN instructions TO system_prompt;

ALTER TABLE core.agents
  DROP COLUMN IF EXISTS agent_type,
  DROP COLUMN IF EXISTS status;

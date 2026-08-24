-- Align the workflow, approval and outbox tables with plan.md §§20-22 and §§30-36, and
-- add the permission axis §28 needs for the workflow tools.
--
-- 0001 created `core.workflows`, `core.workflow_versions`, `core.workflow_triggers`,
-- `core.workflow_runs`, `core.workflow_waits` and `core.approvals` ahead of the feature.
-- The shapes are close, but three things are missing that only matter now that
-- WorkflowCompiler and the worker are real. This is the same amend-an-early-table
-- pattern as 0003 and 0004.
--
--   idempotency_key — Phase 4's acceptance criterion (line 2489) is "No duplicate
--                     workflow when the same event is retried". SQS redelivers: on a
--                     visibility-timeout expiry, on a worker crash mid-handler, and at
--                     least once by design. Deduplicating in application code loses the
--                     race; a unique index does not.
--   step_id         — a run can contain more than one approval or wait, and nothing on
--                     either table said which step a row belonged to. It is also what
--                     makes the pre-interrupt() INSERT idempotent: plan.md line 1457
--                     states that resuming reruns the interrupted node *from its
--                     beginning*, so that INSERT executes again on every resume. Keyed
--                     on (workflow_run_id, step_id) it becomes an upsert; without the
--                     key it silently accumulates duplicate approvals.
--   workflow_run_id — an `agent.run` step spends tokens, and 0004's `core.agent_runs`
--                     can only attribute them to a thread. §49 lines 1893-1907 meters
--                     agent runs and workflow runs per tenant; without this column an
--                     agent's cost inside a workflow is unattributable to the workflow.
--
-- `core.agent_workflow_permissions` is new. §28 lines 1236-1245 require every tool
-- invocation to verify "tenant, user, agent, collection, permission" — but
-- `startWorkflow` and `getWorkflowRun` have no collection to verify against, and
-- `core.agent_collection_permissions` therefore cannot express "this agent may start
-- that workflow". Starting a workflow can create and update records anywhere the
-- workflow reaches, so leaving it ungated would let any published agent bypass its own
-- collection grants by starting a workflow that writes where the agent cannot.
--
-- Requesting a human approval is deliberately *not* given a grant table. It creates no
-- data and escalates nothing — it asks a person to decide. It is gated by
-- `agent_versions.config.canRequestApproval`, alongside `memoryEnabled`, because it is
-- a property of how the agent was configured rather than a resource it reaches.

-- Up Migration

-- Deterministic per trigger source, so the same source event always computes the same
-- key:
--   record   : workflow:<id>:trigger:<trigger_id>:outbox:<outbox_row_id>
--   schedule : workflow:<id>:trigger:<trigger_id>:fire:<scheduled_time_iso>
--   manual   : NULL — a human may legitimately start the same workflow twice, and
--              partial indexes ignore NULLs, so those rows never collide.
ALTER TABLE core.workflow_runs
  ADD COLUMN idempotency_key TEXT;

CREATE UNIQUE INDEX workflow_runs_idempotency_key_idx
  ON core.workflow_runs (idempotency_key) WHERE idempotency_key IS NOT NULL;

-- NOT NULL on waits: §36 lines 1497-1509 keep no process in memory while waiting, so
-- the row *is* the durable state. A wait that cannot be tied back to the step that
-- registered it cannot be resumed into. The default exists only to satisfy the ALTER
-- on an existing table and is dropped immediately; no tenant has rows here yet.
ALTER TABLE core.workflow_waits
  ADD COLUMN step_id TEXT NOT NULL DEFAULT '';
ALTER TABLE core.workflow_waits
  ALTER COLUMN step_id DROP DEFAULT;

-- Nullable on approvals, because `approvals.workflow_run_id` is itself nullable — 0001
-- allows an approval that belongs to no run, and such a row has no step either.
ALTER TABLE core.approvals
  ADD COLUMN step_id TEXT;

CREATE UNIQUE INDEX workflow_waits_run_step_idx
  ON core.workflow_waits (workflow_run_id, step_id);

CREATE UNIQUE INDEX approvals_run_step_idx
  ON core.approvals (workflow_run_id, step_id) WHERE workflow_run_id IS NOT NULL;

-- ON DELETE SET NULL, not CASCADE: usage history is billing and abuse-prevention data
-- (§49), and deleting a workflow run must not erase the record that its agent step ran.
-- Same reasoning as `agent_version_id` in 0004.
ALTER TABLE core.agent_runs
  ADD COLUMN workflow_run_id BIGINT REFERENCES core.workflow_runs(id) ON DELETE SET NULL;

CREATE INDEX agent_runs_workflow_run_idx ON core.agent_runs (workflow_run_id);

-- Which workflows an agent may start (§28). Deny by default, exactly like
-- `core.agent_collection_permissions`: a workflow with no grant row is unreachable, so
-- creating a workflow never widens an existing agent's reach.
CREATE TABLE core.agent_workflow_permissions (
  id                BIGSERIAL PRIMARY KEY,
  agent_id          BIGINT NOT NULL REFERENCES core.agents(id) ON DELETE CASCADE,
  workflow_id       BIGINT NOT NULL REFERENCES core.workflows(id) ON DELETE CASCADE,
  can_start         BOOLEAN NOT NULL DEFAULT FALSE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (agent_id, workflow_id)
);

-- Deleting a workflow cascades to its grants; the index keeps that from scanning.
CREATE INDEX agent_workflow_permissions_workflow_idx
  ON core.agent_workflow_permissions (workflow_id);

-- Down Migration

DROP TABLE IF EXISTS core.agent_workflow_permissions;

DROP INDEX IF EXISTS core.agent_runs_workflow_run_idx;
ALTER TABLE core.agent_runs
  DROP COLUMN IF EXISTS workflow_run_id;

DROP INDEX IF EXISTS core.approvals_run_step_idx;
DROP INDEX IF EXISTS core.workflow_waits_run_step_idx;

ALTER TABLE core.approvals
  DROP COLUMN IF EXISTS step_id;
ALTER TABLE core.workflow_waits
  DROP COLUMN IF EXISTS step_id;

DROP INDEX IF EXISTS core.workflow_runs_idempotency_key_idx;
ALTER TABLE core.workflow_runs
  DROP COLUMN IF EXISTS idempotency_key;

-- Workspaces, part two: remove the training wheels 0006 left on.
--
-- 0006 was the *expand* half — it added `core.workspaces`, `core.workspace_members` and
-- `core.resource_shares`, and gave seven tables a `workspace_id` with `DEFAULT 1` so that
-- code which had never heard of workspaces kept working unchanged. This is the *contract*
-- half, and it does exactly two things:
--
--   1. Drops those defaults, so an INSERT that forgets the workspace fails loudly instead
--      of landing quietly in `general`. The default existed only to satisfy the ALTER;
--      keeping it would mean every future INSERT is one omission away from putting a
--      customer's data in the wrong department, silently. Same technique, and the same
--      reason, as `workflow_waits.step_id` in 0005.
--
--   2. Re-keys the four tables whose keys people actually type, so a key is unique per
--      *workspace* rather than per tenant. Sales and Operations may both have a
--      collection called Customers, an agent called Dispatcher, a workflow called
--      Escalation.
--
-- **This migration must not ship ahead of the code.** Every caller has to be passing a
-- workspace before the defaults go, and every `ON CONFLICT (key)` has to name
-- `(workspace_id, key)` before the constraints move. Both were done first; this is what
-- makes the change safe rather than what makes it work.
--
-- ## What is deliberately not re-keyed
--
-- `core.collections.physical_table` stays tenant-wide UNIQUE. Backing tables all live in
-- the one `data` schema and their names come from a tenant-wide sequence
-- (`collection_<id>`), so per-workspace uniqueness would be both wrong and unenforceable.
-- This is the same property that makes the whole change cheap: physical identifiers have
-- never been derived from customer-supplied names (invariant 4), so re-keying the
-- human-facing keys touches no DDL and no data.
--
-- `core.workspaces.key` also stays tenant-wide UNIQUE — workspaces are the top of the
-- naming hierarchy inside a database, so there is nothing above them to scope by.
--
-- ## agent_threads is a security boundary, not a naming convenience
--
-- `external_thread_id` arrives from the *client* on the chat route. Tenant-wide
-- uniqueness meant a thread id copied out of another workspace could resolve on the
-- strength of the agent key and the owner alone. Scoping the constraint is what lets
-- every lookup carry a workspace predicate that actually means something.

-- Up Migration

ALTER TABLE core.collections   ALTER COLUMN workspace_id DROP DEFAULT;
ALTER TABLE core.agents        ALTER COLUMN workspace_id DROP DEFAULT;
ALTER TABLE core.workflows     ALTER COLUMN workspace_id DROP DEFAULT;
ALTER TABLE core.agent_threads ALTER COLUMN workspace_id DROP DEFAULT;
ALTER TABLE core.file_objects  ALTER COLUMN workspace_id DROP DEFAULT;
ALTER TABLE core.approvals     ALTER COLUMN workspace_id DROP DEFAULT;

ALTER TABLE core.collections DROP CONSTRAINT collections_key_key;
ALTER TABLE core.collections ADD CONSTRAINT collections_workspace_key_key
  UNIQUE (workspace_id, key);

ALTER TABLE core.agents DROP CONSTRAINT agents_key_key;
ALTER TABLE core.agents ADD CONSTRAINT agents_workspace_key_key
  UNIQUE (workspace_id, key);

ALTER TABLE core.workflows DROP CONSTRAINT workflows_key_key;
ALTER TABLE core.workflows ADD CONSTRAINT workflows_workspace_key_key
  UNIQUE (workspace_id, key);

ALTER TABLE core.agent_threads DROP CONSTRAINT agent_threads_external_thread_id_key;
ALTER TABLE core.agent_threads ADD CONSTRAINT agent_threads_workspace_thread_key
  UNIQUE (workspace_id, external_thread_id);

-- Down Migration

ALTER TABLE core.agent_threads DROP CONSTRAINT IF EXISTS agent_threads_workspace_thread_key;
ALTER TABLE core.agent_threads ADD CONSTRAINT agent_threads_external_thread_id_key
  UNIQUE (external_thread_id);

ALTER TABLE core.workflows DROP CONSTRAINT IF EXISTS workflows_workspace_key_key;
ALTER TABLE core.workflows ADD CONSTRAINT workflows_key_key UNIQUE (key);

ALTER TABLE core.agents DROP CONSTRAINT IF EXISTS agents_workspace_key_key;
ALTER TABLE core.agents ADD CONSTRAINT agents_key_key UNIQUE (key);

ALTER TABLE core.collections DROP CONSTRAINT IF EXISTS collections_workspace_key_key;
ALTER TABLE core.collections ADD CONSTRAINT collections_key_key UNIQUE (key);

ALTER TABLE core.approvals     ALTER COLUMN workspace_id SET DEFAULT 1;
ALTER TABLE core.file_objects  ALTER COLUMN workspace_id SET DEFAULT 1;
ALTER TABLE core.agent_threads ALTER COLUMN workspace_id SET DEFAULT 1;
ALTER TABLE core.workflows     ALTER COLUMN workspace_id SET DEFAULT 1;
ALTER TABLE core.agents        ALTER COLUMN workspace_id SET DEFAULT 1;
ALTER TABLE core.collections   ALTER COLUMN workspace_id SET DEFAULT 1;

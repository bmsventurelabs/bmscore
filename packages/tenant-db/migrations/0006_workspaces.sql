-- Workspaces: department-sized containers inside one tenant.
--
-- A tenant has been one flat namespace until now — every collection, agent and workflow
-- in an organisation is reachable by every member of it. Workspaces divide that space so
-- Sales and Operations can hold their own collections without seeing each other's, with
-- an explicit grant table for the cases where they genuinely share one.
--
-- **A workspace is an authorisation boundary, not an isolation boundary.** Tenant
-- isolation is enforced by PostgreSQL — a role that reaches exactly one database, which
-- is what `pnpm verify:isolation` asserts. Workspace separation is enforced by
-- application code: a `workspace_id` predicate that every query has to carry. A bug in a
-- WHERE clause leaks across workspaces; no bug in application code can leak across
-- tenants. So a workspace gets no database, no role, no bucket, no cluster and no
-- schema — it is a row in this database and an argument on every function signature.
-- Nothing in `verify:isolation` changes.
--
-- ## This is the *expand* half. 0007 tightens.
--
-- Everything here is backward compatible on purpose: `workspace_id` is added with
-- `DEFAULT 1`, and the unique constraints are left alone. Code that has not yet learned
-- about workspaces keeps working unchanged — its inserts land in `general` and its
-- `ON CONFLICT (key)` clauses still match a constraint that still exists.
--
-- That is not timidity, it is what makes the change reviewable. Dropping the defaults and
-- re-keying `collections`, `agents`, `workflows` and `agent_threads` in this same file
-- breaks every insert and every upsert in the repository at once, so the schema and the
-- several thousand lines that honour it would have to land as one unreviewable commit.
-- Split in two, each half is separately true: this one adds the vocabulary, and `0007`
-- removes the training wheels once every caller passes a workspace explicitly.
--
-- `0007` therefore does exactly two things, and must not ship before the code does:
--
--   * `ALTER COLUMN workspace_id DROP DEFAULT` on each table, so an insert that forgets
--     the workspace fails loudly instead of landing quietly in `general` — the same
--     technique, for the same reason, as `workflow_waits.step_id` in 0005;
--   * swaps `collections.key`, `agents.key`, `workflows.key` and
--     `agent_threads.external_thread_id` to be unique *per workspace*, so Sales and
--     Operations may both have a collection called Customers.
--
-- That second one is safe only because physical identifiers have never been derived from
-- customer-supplied names (invariant 4): backing tables stay `collection_<id>` from a
-- tenant-wide sequence, `physical_table` stays tenant-wide UNIQUE, and the `data` schema
-- is untouched by either migration.
--
-- ## Why the default workspace is seeded here rather than by provisioning
--
-- `createOrganisationWithTenant` writes DynamoDB before any tenant database exists, so it
-- cannot insert this row; and asking each of the five provisioning paths (shared-local,
-- the provisioning task, dev-seed-tenant and the test fixtures) to insert it means a
-- sixth path added later silently produces a tenant with no workspace. Every one of those
-- paths already calls `runTenantMigrations`, so seeding it here makes "a migrated tenant
-- has a workspace" true by construction, with nothing to remember and no provisioning
-- code to change.
--
-- Tables that reach a workspace through a parent are deliberately left alone: `fields`,
-- `views` and `managed_indexes` via `collection_id`; `agent_versions` and both agent
-- permission tables via `agent_id`; `workflow_versions`, `workflow_triggers`,
-- `workflow_runs` and `workflow_waits` via `workflow_id`. Denormalising those would add
-- a second place for the same fact to be wrong.
--
-- `approvals` is the one deliberate denormalisation. Its `workflow_run_id` is nullable —
-- an ad-hoc approval belongs to no run and so has no workflow to inherit a workspace
-- from — and the inbox query needs one indexed predicate rather than a two-hop join.
--
-- The two history tables get a *nullable* column with ON DELETE SET NULL, unlike
-- everything else here. Usage and audit history is billing and abuse-prevention data;
-- 0004 and 0005 both state that deleting the thing must not erase the record that it
-- ran, and a workspace is no different. Everything else is ON DELETE RESTRICT, which
-- makes deleting a non-empty workspace fail rather than cascade away customer data.
-- Deleting a workspace is not implemented; RESTRICT is what keeps that honest.

-- Up Migration

CREATE TABLE core.workspaces (
  id                BIGSERIAL PRIMARY KEY,
  -- Generated from the display name by `uniqueKey(slugify(name), taken)`, never taken
  -- from the customer verbatim. Unique per tenant: workspaces are the top of the
  -- naming hierarchy inside a database.
  key               TEXT NOT NULL UNIQUE,
  name              TEXT NOT NULL,
  description       TEXT,
  -- The workspace every migrated tenant starts with. At most one, enforced below.
  is_default        BOOLEAN NOT NULL DEFAULT FALSE,
  created_by        TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- At most one default. A constant expression index with a partial predicate is the
-- standard way to say "at most one row satisfying this".
CREATE UNIQUE INDEX workspaces_one_default_idx
  ON core.workspaces ((TRUE)) WHERE is_default;

-- The workspace every tenant gets, at id 1, so the ALTERs below can default to it.
INSERT INTO core.workspaces (id, key, name, description, is_default)
VALUES (1, 'general', 'General', 'The workspace every tenant starts with.', TRUE);

SELECT setval(pg_get_serial_sequence('core.workspaces', 'id'), 1, true);

-- ---------------------------------------------------------------------------
-- Membership
-- ---------------------------------------------------------------------------

-- Who may reach a workspace.
--
-- This is the *second* gate, never the first. Organisation membership lives in DynamoDB
-- and is still the only thing that turns a browser-supplied organisation id into access
-- (invariant 3); this table is consulted only after that has already succeeded. A
-- browser-supplied workspace key gets exactly the same treatment for the same reason:
-- it is a request, resolved server-side, never proof of anything.
--
-- `user_id` is the Cognito `sub`, matching `Actor.id`, `audit_events.actor_id` and
-- `created_by` throughout. No foreign key is possible — identities live in Cognito and
-- DynamoDB, not here. The consequence is that removing someone from the organisation
-- leaves rows behind, which is harmless: organisation membership is resolved first and
-- denies them before this table is ever read. No sweep is needed.
--
-- Roles are the same three names in the same total order the organisation uses. There is
-- no permission matrix here, and adding one would cross a documented non-goal.
CREATE TABLE core.workspace_members (
  workspace_id      BIGINT NOT NULL REFERENCES core.workspaces(id) ON DELETE CASCADE,
  user_id           TEXT NOT NULL,
  role              TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id)
);

-- "Which workspaces can this person reach?" — the organisation-wide listing.
CREATE INDEX workspace_members_user_idx ON core.workspace_members (user_id);

-- ---------------------------------------------------------------------------
-- Scoping the resources
-- ---------------------------------------------------------------------------

ALTER TABLE core.collections
  ADD COLUMN workspace_id BIGINT NOT NULL DEFAULT 1
    REFERENCES core.workspaces(id) ON DELETE RESTRICT;

ALTER TABLE core.agents
  ADD COLUMN workspace_id BIGINT NOT NULL DEFAULT 1
    REFERENCES core.workspaces(id) ON DELETE RESTRICT;

ALTER TABLE core.workflows
  ADD COLUMN workspace_id BIGINT NOT NULL DEFAULT 1
    REFERENCES core.workspaces(id) ON DELETE RESTRICT;

ALTER TABLE core.agent_threads
  ADD COLUMN workspace_id BIGINT NOT NULL DEFAULT 1
    REFERENCES core.workspaces(id) ON DELETE RESTRICT;

ALTER TABLE core.file_objects
  ADD COLUMN workspace_id BIGINT NOT NULL DEFAULT 1
    REFERENCES core.workspaces(id) ON DELETE RESTRICT;

-- Denormalised deliberately: `workflow_run_id` is nullable, so an ad-hoc approval has no
-- run to inherit a workspace from, and the pending-inbox query wants one predicate.
ALTER TABLE core.approvals
  ADD COLUMN workspace_id BIGINT NOT NULL DEFAULT 1
    REFERENCES core.workspaces(id) ON DELETE RESTRICT;

-- History. Nullable and SET NULL, for the reason given in the header.
ALTER TABLE core.agent_runs
  ADD COLUMN workspace_id BIGINT REFERENCES core.workspaces(id) ON DELETE SET NULL;

ALTER TABLE core.audit_events
  ADD COLUMN workspace_id BIGINT REFERENCES core.workspaces(id) ON DELETE SET NULL;

-- ---------------------------------------------------------------------------
-- Cross-workspace sharing
-- ---------------------------------------------------------------------------

-- The deliberate exception to "workspaces cannot see each other".
--
-- Deny by default, exactly like `core.agent_collection_permissions`: a collection with
-- no row here is unreachable from any other workspace, so creating a collection never
-- widens anything. And like that table, the grant is per resource rather than per
-- workspace-pair — "Operations trusts Sales" cannot answer "what, exactly, can Sales
-- see?" without replaying history, whereas these rows answer it with a SELECT.
--
-- v1 shares collections only. Agents and workflows stay workspace-local: sharing an
-- agent implicitly shares read of everything that agent can reach, which needs UX
-- thought before it needs a schema. `resource_type` exists so that arrives as nullable
-- `agent_id`/`workflow_id` columns and a widened CHECK, rather than a table rewrite.
--
-- A real foreign key rather than a polymorphic `resource_id`, so dropping a collection
-- drops the grants that pointed at it.
--
-- The four booleans are a *ceiling*, not a permission. Effective access is always the
-- AND of this grant and whatever the caller already had — an agent granted write on a
-- collection shared read-only gets read.
CREATE TABLE core.resource_shares (
  id                   BIGSERIAL PRIMARY KEY,
  resource_type        TEXT NOT NULL DEFAULT 'collection'
                         CHECK (resource_type = 'collection'),
  collection_id        BIGINT NOT NULL REFERENCES core.collections(id) ON DELETE CASCADE,
  owner_workspace_id   BIGINT NOT NULL REFERENCES core.workspaces(id) ON DELETE CASCADE,
  grantee_workspace_id BIGINT NOT NULL REFERENCES core.workspaces(id) ON DELETE CASCADE,
  can_read             BOOLEAN NOT NULL DEFAULT FALSE,
  can_create           BOOLEAN NOT NULL DEFAULT FALSE,
  can_update           BOOLEAN NOT NULL DEFAULT FALSE,
  can_delete           BOOLEAN NOT NULL DEFAULT FALSE,
  created_by           TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (owner_workspace_id <> grantee_workspace_id),
  UNIQUE (collection_id, grantee_workspace_id)
);

-- Every request resolves its grants by grantee: this is the read pattern.
CREATE INDEX resource_shares_grantee_idx
  ON core.resource_shares (grantee_workspace_id);

-- ---------------------------------------------------------------------------
-- Indexes for the new predicates
-- ---------------------------------------------------------------------------

-- `findMatchingTriggers` runs on every record event and now carries a workspace
-- predicate. Without this it stops being the one indexed query its own comment claims.
CREATE INDEX workflows_workspace_enabled_idx
  ON core.workflows (workspace_id, is_enabled);

CREATE INDEX agents_workspace_idx    ON core.agents (workspace_id);
CREATE INDEX approvals_workspace_idx ON core.approvals (workspace_id, created_at DESC);
CREATE INDEX file_objects_workspace_idx ON core.file_objects (workspace_id);

-- Down Migration

DROP INDEX IF EXISTS core.file_objects_workspace_idx;
DROP INDEX IF EXISTS core.approvals_workspace_idx;
DROP INDEX IF EXISTS core.agents_workspace_idx;
DROP INDEX IF EXISTS core.workflows_workspace_enabled_idx;

DROP TABLE IF EXISTS core.resource_shares;

ALTER TABLE core.audit_events   DROP COLUMN IF EXISTS workspace_id;
ALTER TABLE core.agent_runs     DROP COLUMN IF EXISTS workspace_id;
ALTER TABLE core.approvals      DROP COLUMN IF EXISTS workspace_id;
ALTER TABLE core.file_objects   DROP COLUMN IF EXISTS workspace_id;
ALTER TABLE core.agent_threads  DROP COLUMN IF EXISTS workspace_id;
ALTER TABLE core.workflows      DROP COLUMN IF EXISTS workspace_id;
ALTER TABLE core.agents         DROP COLUMN IF EXISTS workspace_id;
ALTER TABLE core.collections    DROP COLUMN IF EXISTS workspace_id;

DROP TABLE IF EXISTS core.workspace_members;

DROP INDEX IF EXISTS core.workspaces_one_default_idx;
DROP TABLE IF EXISTS core.workspaces;

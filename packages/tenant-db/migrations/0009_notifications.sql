-- In-app notifications: the events that already happen, told to somebody.
--
-- Three things in this platform have always happened silently. An approval parks in
-- `core.approvals` and waits for somebody to think of looking. A workflow run fails and
-- the only trace is a row in `core.workflow_runs` nobody is watching. A person joins an
-- organisation and the people already in it find out by noticing. This is the table that
-- ends that.
--
-- ## Why the tenant database and not the control plane
--
-- A notification carries tenant content — an approval's title, a workflow's name, a link
-- into somebody's data. `plan.md` line 223 is explicit that operational customer data
-- lives in the tenant's own cluster and never in the shared control plane, and a bell
-- full of "Refund for order 4471 needs approval" is exactly that. Putting it in DynamoDB
-- would have made one query serve a cross-organisation bell, and would have moved
-- fragments of every tenant's data into the one place that is shared.
--
-- The cost is stated rather than hidden: **the bell is scoped to the organisation you
-- are looking at.** Switching organisations switches the bell. That matches Activity and
-- Approvals, which are already organisation-scoped for the same reason, and it is the
-- honest consequence of keeping tenant data in the tenant.
--
-- ## `workspace_id` is nullable, and that is the design
--
-- An approval and a failed run belong to a workspace. A membership change belongs to the
-- organisation and to no workspace in it. A nullable column says that plainly; the
-- alternative — inventing a "general" workspace for organisation-level news — would put
-- a row in a department it has nothing to do with, and every read would have to know.
--
-- Reads still carry a workspace predicate for the rows that have one (§1.11: a workspace
-- is an authorisation boundary enforced by application code), so somebody removed from
-- Sales stops seeing Sales' notifications even though the rows were addressed to them.
--
-- ## Deduplication
--
-- `dedupe_key` is what makes delivery at-least-once safe. The worker consumes from a
-- queue with at-least-once semantics and the outbox reconciler republishes, so the same
-- approval can arrive twice; without this, a retry is a second copy in somebody's bell.
-- Nullable, with a partial unique index, because not every notification has a natural
-- key — and a NULL in a unique index does not collide, which is exactly the behaviour a
-- keyless notification wants.

-- Up Migration

CREATE TABLE core.notifications (
  id            BIGSERIAL PRIMARY KEY,
  -- NULL for organisation-level news. See the header.
  workspace_id  BIGINT REFERENCES core.workspaces(id) ON DELETE CASCADE,
  -- The recipient's Cognito `sub`, the same identifier `memberships` partitions on.
  user_id       TEXT NOT NULL,
  kind          TEXT NOT NULL,
  title         TEXT NOT NULL,
  body          TEXT,
  -- A relative path into the app. Relative on purpose: an absolute URL stored here
  -- would bake in a hostname that differs per stage and outlives a domain change.
  link          TEXT,
  -- What it is about, so a reader can be pointed at the thing rather than a page.
  resource_type TEXT,
  resource_id   TEXT,
  dedupe_key    TEXT,
  read_at       TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The bell's own query: this person's, newest first.
CREATE INDEX notifications_user_created_idx
  ON core.notifications (user_id, created_at DESC);

-- The unread count, which is rendered on every page of the app and must stay cheap as
-- the table grows. Partial, because read rows are the overwhelming majority over time.
CREATE INDEX notifications_unread_idx
  ON core.notifications (user_id, created_at DESC)
  WHERE read_at IS NULL;

-- At-least-once delivery made idempotent. See the header.
CREATE UNIQUE INDEX notifications_dedupe_idx
  ON core.notifications (user_id, dedupe_key)
  WHERE dedupe_key IS NOT NULL;

-- Down Migration

DROP TABLE core.notifications;

-- Align `core.managed_indexes` with plan.md §18 (lines 814-823).
--
-- §18 specifies the columns `id, collection_id, field_id, reason, status, created_at`.
-- 0001 created the table ahead of the feature and landed on a different shape: it has
-- `definition` but no `field_id`, `reason` or `status`. All three matter now that
-- IndexManager is real:
--
--   field_id  — an index exists because of one field, and must disappear with it. The
--               FK's ON DELETE CASCADE is what makes `deleteField` complete rather
--               than leaving a bookkeeping row behind.
--   reason    — why the platform created it, so a later phase can tell the
--               deterministic indexes apart from usage-driven ones (§18 lines 804-810).
--   status    — `CREATE INDEX CONCURRENTLY` on a populated table happens outside the
--               metadata transaction and can fail on its own. Without a status the row
--               would claim an index that is not there.
--
-- `definition` is kept: it records the statement actually issued, which is what a
-- reconciliation pass needs to compare against pg_indexes.

-- Up Migration

ALTER TABLE core.managed_indexes
  ADD COLUMN field_id BIGINT REFERENCES core.fields(id) ON DELETE CASCADE,
  ADD COLUMN reason   TEXT NOT NULL DEFAULT 'unspecified',
  ADD COLUMN status   TEXT NOT NULL DEFAULT 'active';

CREATE INDEX managed_indexes_field_idx ON core.managed_indexes (field_id);

-- Down Migration

DROP INDEX IF EXISTS core.managed_indexes_field_idx;

ALTER TABLE core.managed_indexes
  DROP COLUMN IF EXISTS status,
  DROP COLUMN IF EXISTS reason,
  DROP COLUMN IF EXISTS field_id;

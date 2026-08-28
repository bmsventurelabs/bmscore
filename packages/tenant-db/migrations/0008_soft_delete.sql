-- Soft delete: a tombstone instead of a `DELETE`, for records, collections and fields.
--
-- Until now every delete in this platform was final, and recovery meant an operator
-- restoring the whole tenant — which on a shared cluster means rewinding its neighbours
-- too. This makes the ordinary case ordinary: a `deleted_at` timestamp, a trash somebody
-- can look in, and a purge that eventually makes it real.
--
-- ## The three things worth reading before changing this
--
-- **A key must be reusable once its owner is in the trash.** `UNIQUE (workspace_id, key)`
-- would otherwise keep a deleted collection's name reserved forever — delete `customers`,
-- try to create `customers`, and be told it already exists by something you cannot see.
-- So the two constraints people *type into* become partial indexes over live rows only.
--
-- **The two physical constraints stay unconditional, and that is the point.** A
-- tombstoned collection still owns its `data.collection_<id>` table, and a tombstoned
-- field still owns its column — neither name is free, because the object is still there.
-- `physical_table` and `physical_column` therefore keep their plain uniqueness. This is
-- the whole difference between "deleted" and "dropped", and it is what makes restore a
-- one-column update rather than a rebuild.
--
-- **Unique field indexes must ignore tombstones.** They already exclude NULLs; they now
-- exclude deleted rows as well. Without this, deleting a record and re-entering the same
-- invoice number fails against a row nobody can see. The existing ones are rebuilt below
-- from `core.managed_indexes`, which is the register of every index this platform made.
--
-- ## Why the data tables are altered in a loop
--
-- Records live in `data.collection_<id>` tables created at run time, so there is no fixed
-- list to write out. `core.collections.physical_table` is the authority for which tables
-- exist — the same authority `SchemaManager` uses — rather than a `LIKE 'collection\_%'`
-- scan of `information_schema`, which would also sweep up anything a person had created
-- by hand and named similarly.
--
-- New collections get the column from `SchemaManager.createCollection`. That is a second
-- definition of the same fact, which is a real cost; the test suite creates a collection
-- through the manager and asserts the column is there, so the two cannot drift silently.

-- Up Migration

ALTER TABLE core.collections ADD COLUMN deleted_at TIMESTAMPTZ;
ALTER TABLE core.fields      ADD COLUMN deleted_at TIMESTAMPTZ;

-- Keys people type: unique among the living only.
ALTER TABLE core.collections DROP CONSTRAINT collections_workspace_key_key;
CREATE UNIQUE INDEX collections_workspace_key_live
  ON core.collections (workspace_id, key)
  WHERE deleted_at IS NULL;

ALTER TABLE core.fields DROP CONSTRAINT fields_collection_id_key_key;
CREATE UNIQUE INDEX fields_collection_key_live
  ON core.fields (collection_id, key)
  WHERE deleted_at IS NULL;

-- Finding the trash, and finding what the purge sweep is due to remove. Partial, because
-- the interesting rows are always the small minority.
CREATE INDEX collections_deleted_at_idx ON core.collections (deleted_at)
  WHERE deleted_at IS NOT NULL;
CREATE INDEX fields_deleted_at_idx ON core.fields (deleted_at)
  WHERE deleted_at IS NOT NULL;

-- Every backing table gains the column and its own partial index.
DO $$
DECLARE
  target TEXT;
BEGIN
  FOR target IN
    SELECT physical_table FROM core.collections ORDER BY id
  LOOP
    EXECUTE format('ALTER TABLE data.%I ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ', target);
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I ON data.%I (deleted_at) WHERE deleted_at IS NOT NULL',
      target || '_deleted_at_idx',
      target
    );
  END LOOP;
END
$$;

-- Rebuild the unique-field indexes so a tombstoned row stops occupying its value.
--
-- Driven from `core.managed_indexes` rather than from `pg_index`: that table is the
-- register of every index this platform created, and rebuilding anything outside it
-- would mean this migration silently taking ownership of an operator's hand-made index.
DO $$
DECLARE
  entry RECORD;
BEGIN
  FOR entry IN
    SELECT mi.index_name,
           c.physical_table,
           f.physical_column
      FROM core.managed_indexes mi
      JOIN core.collections c ON c.id = mi.collection_id
      JOIN core.fields f      ON f.id = mi.field_id
     WHERE mi.reason = 'unique_field'
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS data.%I', entry.index_name);
    EXECUTE format(
      'CREATE UNIQUE INDEX %I ON data.%I (%I) WHERE %I IS NOT NULL AND deleted_at IS NULL',
      entry.index_name,
      entry.physical_table,
      entry.physical_column,
      entry.physical_column
    );
    -- `definition` is what the platform believes it built; leaving it stale would make
    -- the register lie about the very index it is the register of.
    UPDATE core.managed_indexes
       SET definition = format(
             'CREATE UNIQUE INDEX %I ON data.%I (%I) WHERE %I IS NOT NULL AND deleted_at IS NULL',
             entry.index_name, entry.physical_table, entry.physical_column, entry.physical_column
           )
     WHERE index_name = entry.index_name;
  END LOOP;
END
$$;

-- Down Migration

-- Tombstoned rows are dropped on the way down, not resurrected. A row this migration
-- put in the trash was deleted by somebody; bringing it back because the schema moved
-- would be a surprising way to lose a deletion.
DO $$
DECLARE
  target TEXT;
BEGIN
  FOR target IN
    SELECT physical_table FROM core.collections ORDER BY id
  LOOP
    EXECUTE format('DELETE FROM data.%I WHERE deleted_at IS NOT NULL', target);
    EXECUTE format('DROP INDEX IF EXISTS data.%I', target || '_deleted_at_idx');
    EXECUTE format('ALTER TABLE data.%I DROP COLUMN IF EXISTS deleted_at', target);
  END LOOP;
END
$$;

DO $$
DECLARE
  entry RECORD;
BEGIN
  FOR entry IN
    SELECT mi.index_name, c.physical_table, f.physical_column
      FROM core.managed_indexes mi
      JOIN core.collections c ON c.id = mi.collection_id
      JOIN core.fields f      ON f.id = mi.field_id
     WHERE mi.reason = 'unique_field'
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS data.%I', entry.index_name);
    EXECUTE format(
      'CREATE UNIQUE INDEX %I ON data.%I (%I) WHERE %I IS NOT NULL',
      entry.index_name, entry.physical_table, entry.physical_column, entry.physical_column
    );
    UPDATE core.managed_indexes
       SET definition = format(
             'CREATE UNIQUE INDEX %I ON data.%I (%I) WHERE %I IS NOT NULL',
             entry.index_name, entry.physical_table, entry.physical_column, entry.physical_column
           )
     WHERE index_name = entry.index_name;
  END LOOP;
END
$$;

DELETE FROM core.fields      WHERE deleted_at IS NOT NULL;
DELETE FROM core.collections WHERE deleted_at IS NOT NULL;

DROP INDEX IF EXISTS core.fields_deleted_at_idx;
DROP INDEX IF EXISTS core.collections_deleted_at_idx;

DROP INDEX IF EXISTS core.fields_collection_key_live;
ALTER TABLE core.fields ADD CONSTRAINT fields_collection_id_key_key UNIQUE (collection_id, key);

DROP INDEX IF EXISTS core.collections_workspace_key_live;
ALTER TABLE core.collections ADD CONSTRAINT collections_workspace_key_key UNIQUE (workspace_id, key);

ALTER TABLE core.fields      DROP COLUMN deleted_at;
ALTER TABLE core.collections DROP COLUMN deleted_at;

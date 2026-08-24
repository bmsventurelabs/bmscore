-- Attach uploaded files to the specific field that holds them (plan.md §19).
--
-- 0001 gave `core.file_objects` a `collection_id` and a `record_id` but no `field_id`,
-- which is not enough to resolve a file field's value: a collection may have several
-- file fields ("Before Photos", "After Photos"), and without the field reference every
-- one of them would read back the same set of rows.
--
-- With this column a file field's value is simply "the file_objects rows matching this
-- field_id and record_id" — the same shape relationship fields resolve through, and no
-- JSONB array on the record itself.

-- Up Migration

ALTER TABLE core.file_objects
  ADD COLUMN field_id BIGINT REFERENCES core.fields(id) ON DELETE CASCADE;

-- The read path is always "files for this field on this record", so index the pair.
CREATE INDEX file_objects_field_record_idx
  ON core.file_objects (field_id, record_id);

-- Down Migration

DROP INDEX IF EXISTS core.file_objects_field_record_idx;

ALTER TABLE core.file_objects
  DROP COLUMN IF EXISTS field_id;

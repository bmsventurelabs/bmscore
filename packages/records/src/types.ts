/**
 * Domain types for the dynamic system of record.
 *
 * Zod schemas here validate *structure* — the shapes an API caller may send. Per-value
 * validation against a field's declared type lives in field-types.ts, because it
 * depends on metadata that only exists at runtime.
 */
import { z } from 'zod';

/** plan.md §14, lines 655-670. Anything outside this list is rejected. */
export const FIELD_TYPES = [
  'text',
  'long_text',
  'number',
  'boolean',
  'date',
  'datetime',
  'single_select',
  'relationship',
  'user',
  'file',
] as const;

export const FieldTypeSchema = z.enum(FIELD_TYPES);
export type FieldType = z.infer<typeof FieldTypeSchema>;

/**
 * Per-type configuration. Only `single_select` uses `choices` today; the object is
 * open-ended so a later field type can add its own without a migration.
 */
export const FieldOptionsSchema = z
  .object({
    choices: z.array(z.string().min(1)).optional(),
  })
  .catchall(z.unknown());
export type FieldOptions = z.infer<typeof FieldOptionsSchema>;

export interface FieldMetadata {
  id: number;
  collectionId: number;
  key: string;
  name: string;
  fieldType: FieldType;
  /**
   * Physical home of the field. A real column for scalar types; the junction table for
   * `relationship`; a placeholder for `file`, which stores nothing of its own.
   */
  physicalColumn: string;
  isRequired: boolean;
  isUnique: boolean;
  options: FieldOptions;
  relatedCollectionId: number | null;
  position: number;
  /**
   * When this field was moved to the trash, or `null` if it is live.
   *
   * A tombstoned field **keeps its column** — that is the whole distinction between
   * deleting and dropping, and it is what makes restore a one-column update rather than
   * a rebuild that could not recover the data anyway. Every ordinary read excludes
   * these; only the trash asks for them.
   */
  deletedAt: Date | null;
}

/**
 * One deleted record, as the trash lists it.
 *
 * A label and a timestamp, not the record. Rendering a deleted row's full contents
 * would mean re-hydrating its links and files — work nobody needs to decide whether to
 * put something back, on rows that are on their way to being destroyed.
 */
export interface DeletedRecordView {
  id: string;
  /** The collection's label field, if it has one, so the row is recognisable. */
  label: string | null;
  deleted_at: string;
}

/**
 * What is in the trash, as `SchemaManager.listTrash` reports it.
 *
 * Collections and fields are separate lists rather than a nested tree, because they are
 * restored by separate operations and a tree would imply a choice — restore this field
 * but not that one out of a deleted collection — that does not exist.
 */
export interface TrashListing {
  collections: {
    key: string;
    name: string;
    deletedAt: Date;
    /** How many fields come back with it. */
    fieldCount: number;
  }[];
  fields: {
    collectionKey: string;
    key: string;
    name: string;
    fieldType: FieldType;
    deletedAt: Date;
  }[];
}

export interface CollectionMetadata {
  id: number;
  /**
   * The workspace this collection belongs to.
   *
   * Carried on the metadata rather than looked up, because every reachability decision
   * needs it and a second query to answer "whose is this?" would be one more place to
   * forget. `ReachableSet` reads exactly this field plus `id`.
   */
  workspaceId: number;
  key: string;
  name: string;
  description: string | null;
  physicalTable: string;
  isSystem: boolean;
  /** When this collection was moved to the trash, or `null`. Its table survives. */
  deletedAt: Date | null;
  fields: FieldMetadata[];
}

/**
 * A saved way of looking at a collection (plan.md §13, line 603). MVP creates exactly
 * one per collection — the grid every collection opens in — so `definition` stays
 * empty and there is no view editor. `core.views` has carried the shape since the
 * first migration; this is what finally writes to it.
 */
export interface ViewMetadata {
  id: number;
  collectionId: number;
  key: string;
  name: string;
  viewType: string;
}

/** The one view `createDefaultView` writes. `UNIQUE (collection_id, key)` keys off it. */
export const DEFAULT_VIEW_KEY = 'default';
export const DEFAULT_VIEW_NAME = 'All records';

/**
 * Who performed a mutation — recorded on the row and in `core.audit_events` (§48).
 *
 * `'channel'` arrived with Stage 15 and is the one actor type that represents somebody
 * **outside the organisation**: a customer on WhatsApp, with no login and no membership.
 * Its id is always `channel:<key>` — the channel, never the person — because a phone
 * number is not a login (invariant 3) and admission is not authorisation (§2.29).
 *
 * The union is closed on purpose. `core.audit_events.actor_type` is `TEXT` and would have
 * accepted anything, so adding a caller could have been a one-line change nobody reviewed;
 * making it a compile error means every new kind of actor is a decision. No migration was
 * needed for this one — only a line here.
 */
export interface Actor {
  type: 'user' | 'agent' | 'workflow' | 'system' | 'channel';
  id: string;
}

// ---------------------------------------------------------------------------
// Schema mutation inputs
// ---------------------------------------------------------------------------

export const NewFieldSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    type: FieldTypeSchema,
    required: z.boolean().default(false),
    unique: z.boolean().default(false),
    options: FieldOptionsSchema.default({}),
    /** Target collection key — required for, and only valid on, `relationship`. */
    relatedCollection: z.string().min(1).optional(),
  })
  .strict();
export type NewFieldInput = z.infer<typeof NewFieldSchema>;

export const CreateCollectionSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    description: z.string().trim().max(2000).nullish(),
    fields: z.array(NewFieldSchema).max(200).default([]),
  })
  .strict();
export type CreateCollectionInput = z.infer<typeof CreateCollectionSchema>;

/** plan.md §15, lines 715-721: only the user-visible name is renameable. */
export const RenameSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    description: z.string().trim().max(2000).nullish(),
  })
  .strict();
export type RenameInput = z.infer<typeof RenameSchema>;

// ---------------------------------------------------------------------------
// Record values
// ---------------------------------------------------------------------------

/** A relationship value as it reads back: the linked records, with a display label. */
export interface LinkedRecord {
  id: string;
  label: string | null;
}

/** A file value as it reads back. Bytes live in the tenant's S3 bucket (§19). */
export interface AttachedFile {
  id: string;
  file_name: string;
  content_type: string | null;
  size_bytes: number | null;
  status: string;
}

export type RecordFieldValue = string | number | boolean | null | LinkedRecord[] | AttachedFile[];

export interface RecordView {
  id: string;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  updated_by: string | null;
  /** Keyed by field key, never by physical column. */
  fields: Record<string, RecordFieldValue>;
}

/**
 * Written values, keyed by field key. `relationship` accepts an array of record ids
 * (a full replacement of the link set). `file` is read-only here — attaching and
 * detaching happen through the files API, which owns the S3 object lifecycle.
 */
export const RecordValuesSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.string())]),
);
export type RecordValues = z.infer<typeof RecordValuesSchema>;

// ---------------------------------------------------------------------------
// Querying
// ---------------------------------------------------------------------------

export const FILTER_OPERATORS = [
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'contains',
  'starts_with',
  'in',
  'is_empty',
  'is_not_empty',
  /** Relationship only: this record links to the given record id. */
  'links_to',
] as const;

export const FilterOperatorSchema = z.enum(FILTER_OPERATORS);
export type FilterOperator = z.infer<typeof FilterOperatorSchema>;

export const FilterSchema = z
  .object({
    field: z.string().min(1),
    operator: FilterOperatorSchema,
    value: z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.string())]).optional(),
  })
  .strict();
export type Filter = z.infer<typeof FilterSchema>;

export const SortSchema = z
  .object({
    field: z.string().min(1),
    direction: z.enum(['asc', 'desc']).default('asc'),
  })
  .strict();
export type Sort = z.infer<typeof SortSchema>;

export const MAX_PAGE_SIZE = 200;
export const DEFAULT_PAGE_SIZE = 50;

/**
 * plan.md line 783 forbids selecting an entire unbounded collection, so `limit` is
 * always applied and always capped.
 */
export const ListQuerySchema = z
  .object({
    filters: z.array(FilterSchema).max(25).default([]),
    /** How to combine `filters`. */
    match: z.enum(['all', 'any']).default('all'),
    /** MVP supports one sort key plus the id tiebreaker; see cursor.ts. */
    sort: SortSchema.nullish(),
    limit: z.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
    cursor: z.string().min(1).nullish(),
  })
  .strict();
export type ListQuery = z.infer<typeof ListQuerySchema>;

export interface RecordPage {
  records: RecordView[];
  /** Opaque keyset token for the next page, or null at the end (plan.md line 781). */
  next_cursor: string | null;
  has_more: boolean;
}

/**
 * Errors specific to the dynamic system of record.
 *
 * Each extends `AppError` from @bmscore/shared so the API's existing error handler
 * translates them without any Phase 2 additions to the route layer.
 */
import { AppError, BadRequestError } from '@bmscore/shared';

export class CollectionNotFoundError extends AppError {
  constructor(collectionKey: string) {
    super(`Collection "${collectionKey}" does not exist`, 404, 'collection_not_found');
  }
}

export class FieldNotFoundError extends AppError {
  constructor(fieldKey: string, collectionKey: string) {
    super(
      `Field "${fieldKey}" does not exist on collection "${collectionKey}"`,
      404,
      'field_not_found',
    );
  }
}

export class RecordNotFoundError extends AppError {
  constructor(recordId: string, collectionKey: string) {
    super(`Record ${recordId} does not exist in "${collectionKey}"`, 404, 'record_not_found');
  }
}

export class DuplicateCollectionKeyError extends AppError {
  constructor(key: string) {
    super(`A collection with the key "${key}" already exists`, 409, 'duplicate_collection_key');
  }
}

export class DuplicateFieldKeyError extends AppError {
  constructor(key: string, collectionKey: string) {
    super(
      `A field with the key "${key}" already exists on "${collectionKey}"`,
      409,
      'duplicate_field_key',
    );
  }
}

export class UnknownFieldTypeError extends AppError {
  constructor(fieldType: string) {
    super(`Unsupported field type "${fieldType}"`, 400, 'unknown_field_type');
  }
}

/**
 * plan.md §14 (lines 683-688) permits an MVP to refuse unsafe type changes outright
 * rather than guess a conversion. We refuse all of them: a field's type is fixed once
 * created, and changing it means deleting and recreating the field.
 */
export class FieldTypeChangeNotAllowedError extends AppError {
  constructor(fieldKey: string) {
    super(
      `The type of field "${fieldKey}" cannot be changed after creation; delete the field and create a new one`,
      400,
      'field_type_change_not_allowed',
    );
  }
}

export class RelationshipTargetNotFoundError extends AppError {
  constructor(target: string) {
    super(
      `Relationship target collection "${target}" does not exist`,
      400,
      'relationship_target_not_found',
    );
  }
}

/**
 * Deleting a collection that another collection still links to would silently destroy
 * those links, so it is blocked until the referencing field is removed.
 */
export class CollectionInUseError extends AppError {
  constructor(collectionKey: string, referencedBy: readonly string[]) {
    super(
      `Collection "${collectionKey}" is still linked to by: ${referencedBy.join(', ')}. Remove those relationship fields first.`,
      409,
      'collection_in_use',
      { referenced_by: referencedBy },
    );
  }
}

export class InvalidFieldValueError extends AppError {
  constructor(fieldKey: string, reason: string) {
    super(`Invalid value for field "${fieldKey}": ${reason}`, 400, 'invalid_field_value', {
      field: fieldKey,
    });
  }
}

export class InvalidQueryError extends AppError {
  constructor(message: string) {
    super(message, 400, 'invalid_query');
  }
}

/** A generated physical identifier failed its shape check — never expected in practice. */
export class UnsafeIdentifierError extends AppError {
  constructor(identifier: string) {
    super(`Refusing to build SQL with the identifier "${identifier}"`, 500, 'unsafe_identifier');
  }
}

export class DuplicateValueError extends AppError {
  constructor(fieldLabel: string) {
    super(`Another record already has this ${fieldLabel}`, 409, 'duplicate_value', {
      field: fieldLabel,
    });
  }
}

/**
 * Turns a PostgreSQL integrity violation into an AppError.
 *
 * Without this a duplicate value on a unique field surfaces as a 500 "internal error":
 * the constraint is real and the rejection is correct, but the caller is told nothing
 * useful and the log fills with server errors for what is ordinary user input. The
 * database is the only place a uniqueness race can be caught, so the check has to stay
 * there and the translation has to happen here.
 *
 * `resolveFieldLabel` maps a constraint name back to a human field name — our unique
 * indexes are named `uq_c<collectionId>_f<fieldId>`, so the field is recoverable.
 */
export function translateDatabaseError(
  error: unknown,
  resolveFieldLabel: (constraintName: string) => string | undefined,
): unknown {
  const candidate = error as { code?: unknown; constraint?: unknown } | null;
  const code = typeof candidate?.code === 'string' ? candidate.code : undefined;
  const constraint = typeof candidate?.constraint === 'string' ? candidate.constraint : undefined;

  switch (code) {
    case '23505': // unique_violation
      return new DuplicateValueError(
        (constraint ? resolveFieldLabel(constraint) : undefined) ?? 'value',
      );
    case '23503': // foreign_key_violation — a link to a record that has since gone
      return new BadRequestError('A linked record no longer exists');
    case '23502': // not_null_violation
      return new BadRequestError('A required value is missing');
    case '22P02': // invalid_text_representation
    case '22003': // numeric_value_out_of_range
      return new BadRequestError('A value is not valid for its field type');
    default:
      return error;
  }
}

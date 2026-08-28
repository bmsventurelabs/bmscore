'use client';

import {
  Button,
  Field,
  Flex,
  Input,
  NativeSelect,
  Stack,
  Switch,
  Text,
  Textarea,
} from '@chakra-ui/react';
import { LuPaperclip, LuX } from 'react-icons/lu';
import type {
  AttachedFile,
  FieldView,
  LinkedRecord,
  RecordFieldValue,
  RecordWriteValue,
} from '@/lib/server/api';
import { labelFor, type PeopleIndex } from '@/lib/people';

/** Candidate records for a relationship field, keyed by the field it belongs to. */
export type LinkOptions = Record<string, LinkedRecord[]>;

interface FieldInputProps {
  field: FieldView;
  value: RecordFieldValue;
  onChange: (value: RecordFieldValue) => void;
  /**
   * The organisation directory, for `user` fields — id to name, in the order the API
   * sorted it. Empty only if the directory itself could not be read.
   */
  people: PeopleIndex;
  linkOptions: LinkOptions;
  disabled?: boolean;
}

/**
 * One editable field in the record drawer.
 *
 * Each branch produces exactly the shape `RecordValuesSchema` accepts for that type:
 * a `number` for numbers, a `boolean` for checkboxes, `YYYY-MM-DD` for dates, an ISO
 * string for datetimes, and an array of record *ids* for relationships. Getting this
 * wrong is a 400 from the API rather than a silent coercion, which is the right trade —
 * but it means the mapping belongs in one place, and this is it.
 *
 * Clearing a field sends `null`. The engine treats null, undefined and `''` alike as
 * "clear", and refuses when the field is required.
 */
export function FieldInput({
  field,
  value,
  onChange,
  people,
  linkOptions,
  disabled,
}: FieldInputProps) {
  switch (field.type) {
    case 'long_text':
      return (
        <Textarea
          rows={4}
          disabled={disabled}
          value={typeof value === 'string' ? value : ''}
          onChange={(event) => onChange(event.target.value === '' ? null : event.target.value)}
        />
      );

    case 'number':
      return (
        <Input
          type="number"
          step="any"
          disabled={disabled}
          value={typeof value === 'number' ? String(value) : (value as string) || ''}
          onChange={(event) => {
            const raw = event.target.value;
            // An empty box clears the field; anything unparseable is left as-is so the
            // user can keep typing "-" or "1." without it vanishing.
            if (raw === '') return onChange(null);
            const parsed = Number(raw);
            onChange(Number.isNaN(parsed) ? raw : parsed);
          }}
        />
      );

    case 'boolean':
      return (
        <Switch.Root
          checked={value === true}
          disabled={disabled}
          onCheckedChange={(event) => onChange(event.checked)}
        >
          <Switch.HiddenInput />
          <Switch.Control />
          <Switch.Label>{value === true ? 'Yes' : 'No'}</Switch.Label>
        </Switch.Root>
      );

    case 'date':
      return (
        <Input
          type="date"
          disabled={disabled}
          value={typeof value === 'string' ? value.slice(0, 10) : ''}
          onChange={(event) => onChange(event.target.value === '' ? null : event.target.value)}
        />
      );

    case 'datetime':
      return (
        <Input
          type="datetime-local"
          disabled={disabled}
          value={toLocalInput(value)}
          onChange={(event) => {
            const raw = event.target.value;
            if (raw === '') return onChange(null);
            // `datetime-local` has no timezone; the API normalises to ISO, so send an
            // absolute instant rather than a local-looking string it would have to guess at.
            onChange(new Date(raw).toISOString());
          }}
        />
      );

    case 'single_select': {
      const choices = field.options.choices ?? [];
      return (
        <NativeSelect.Root disabled={disabled}>
          <NativeSelect.Field
            value={typeof value === 'string' ? value : ''}
            onChange={(event) => onChange(event.target.value === '' ? null : event.target.value)}
          >
            <option value="">—</option>
            {choices.map((choice) => (
              <option key={choice} value={choice}>
                {choice}
              </option>
            ))}
          </NativeSelect.Field>
          <NativeSelect.Indicator />
        </NativeSelect.Root>
      );
    }

    case 'user': {
      // The organisation directory, readable by any member — so this is a picker of
      // names for everyone, not only for a workspace admin as it was when the options
      // came from the workspace member list. The API still checks the chosen id against
      // the organisation's memberships, so a stranger is refused either way.
      const candidates = Object.keys(people);
      const current = typeof value === 'string' ? value : '';

      return candidates.length > 0 ? (
        <NativeSelect.Root disabled={disabled}>
          <NativeSelect.Field
            value={current}
            onChange={(event) => onChange(event.target.value === '' ? null : event.target.value)}
          >
            <option value="">—</option>
            {/* A value already on the record whose owner has left the organisation is
                not in the directory. Listing it keeps the select from silently
                re-pointing the field at whoever happens to sort first. */}
            {current && !candidates.includes(current) ? (
              <option value={current}>{current}</option>
            ) : null}
            {candidates.map((userId) => (
              <option key={userId} value={userId}>
                {labelFor(people, userId)}
              </option>
            ))}
          </NativeSelect.Field>
          <NativeSelect.Indicator />
        </NativeSelect.Root>
      ) : (
        // Only reachable when the directory could not be read at all. A plain box still
        // lets the record be saved, and the API validates whatever is typed.
        <Input
          disabled={disabled}
          placeholder="User id"
          value={current}
          onChange={(event) => onChange(event.target.value === '' ? null : event.target.value)}
        />
      );
    }

    case 'relationship': {
      const linked = Array.isArray(value) ? (value as LinkedRecord[]) : [];
      const options = linkOptions[field.key] ?? [];
      const linkedIds = new Set(linked.map((link) => link.id));

      return (
        <Stack gap={2}>
          {linked.length > 0 ? (
            <Flex gap={1.5} wrap="wrap">
              {linked.map((link) => (
                <Button
                  key={link.id}
                  size="xs"
                  variant="outline"
                  disabled={disabled}
                  onClick={() =>
                    onChange(linked.filter((other) => other.id !== link.id) as RecordFieldValue)
                  }
                >
                  {link.label ?? `#${link.id}`} <LuX />
                </Button>
              ))}
            </Flex>
          ) : null}

          <NativeSelect.Root disabled={disabled} size="sm">
            <NativeSelect.Field
              value=""
              aria-label={`Link a record to ${field.name}`}
              onChange={(event) => {
                const id = event.target.value;
                if (!id) return;
                const option = options.find((candidate) => candidate.id === id);
                onChange([...linked, option ?? { id, label: null }] as RecordFieldValue);
              }}
            >
              <option value="">Link a record…</option>
              {options
                .filter((option) => !linkedIds.has(option.id))
                .map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label ?? `#${option.id}`}
                  </option>
                ))}
            </NativeSelect.Field>
            <NativeSelect.Indicator />
          </NativeSelect.Root>

          {options.length >= 200 ? (
            <Field.HelperText>
              Showing the first 200 records from the linked table.
            </Field.HelperText>
          ) : null}
        </Stack>
      );
    }

    case 'file': {
      const files = Array.isArray(value) ? (value as AttachedFile[]) : [];
      return (
        <Stack gap={1}>
          {files.length === 0 ? (
            <Text fontSize="sm" color="fg.subtle">
              No files.
            </Text>
          ) : (
            files.map((file) => (
              <Flex key={file.id} align="center" gap={2} fontSize="sm">
                <LuPaperclip />
                <Text truncate>{file.file_name}</Text>
                <Text color="fg.muted" fontSize="xs">
                  {file.status}
                </Text>
              </Flex>
            ))
          )}
          <Field.HelperText>
            Attachments are uploaded directly to storage, not written with the record, so they are
            read-only here.
          </Field.HelperText>
        </Stack>
      );
    }

    default:
      return (
        <Input
          disabled={disabled}
          value={typeof value === 'string' ? value : ''}
          onChange={(event) => onChange(event.target.value === '' ? null : event.target.value)}
        />
      );
  }
}

/** An ISO instant, rendered for `datetime-local`, which wants local wall-clock time. */
function toLocalInput(value: RecordFieldValue): string {
  if (typeof value !== 'string' || !value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

/**
 * Converts the drawer's working value into what the API accepts.
 *
 * Relationships are the only shape that differs: the drawer holds `LinkedRecord[]`
 * because it has to show labels, but `RecordValuesSchema` takes an array of record ids.
 */
export function toApiValue(field: FieldView, value: RecordFieldValue): RecordWriteValue {
  if (field.type === 'relationship') {
    const links = Array.isArray(value) ? (value as LinkedRecord[]) : [];
    return links.map((link) => link.id);
  }
  // Attachments never reach a record write, and the drawer disables them, but the type
  // union still allows one through — an array here would be an AttachedFile[], so it is
  // dropped rather than sent as something the API would refuse.
  if (Array.isArray(value)) return null;
  return value;
}

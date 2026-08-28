'use client';

import { useEffect, useMemo, useRef, useState, useTransition } from 'react';
import { Badge, Button, Field, Stack, Text } from '@chakra-ui/react';
import { LuSave, LuTrash2 } from 'react-icons/lu';
import { FormAlert } from '@/components/form-alert';
import { useDisplayPreferences } from '@/components/display-preferences';
import { formatInstant } from '@/lib/format';
import {
  DrawerBody,
  DrawerCloseTrigger,
  DrawerContent,
  DrawerFooter,
  DrawerHeader,
  DrawerRoot,
  DrawerTitle,
} from '@/components/ui/drawer';
import { isEditable } from '@/lib/fields';
import type { PeopleIndex } from '@/lib/people';
import type {
  FieldView,
  RecordFieldValue,
  RecordViewData,
  RecordWriteValue,
} from '@/lib/server/api';
import { FieldInput, toApiValue, type LinkOptions } from './field-input';
import { deleteRecordsAction, updateRecordAction } from './actions';

interface RecordDrawerProps {
  record: RecordViewData | null;
  fields: FieldView[];
  workspaceKey: string;
  collectionKey: string;
  /** The organisation directory, id to name, for `user` fields and cells. */
  people: PeopleIndex;
  linkOptions: LinkOptions;
  onClose: () => void;
}

/**
 * The full record, in a drawer over the table.
 *
 * It takes the row the list already returned rather than re-fetching it: the list
 * hydrates relationships and attachments alongside the rows, so everything the drawer
 * shows is in hand by the time somebody clicks.
 *
 * Only *changed* fields are sent on save. The API rejects an unknown key rather than
 * ignoring it and refuses a `file` key outright, so sending the whole record back would
 * fail on any collection with an attachment field — and would also overwrite values
 * another person changed while this drawer sat open.
 */
export function RecordDrawer({
  record,
  fields,
  workspaceKey,
  collectionKey,
  people,
  linkOptions,
  onClose,
}: RecordDrawerProps) {
  const [draft, setDraft] = useState<Record<string, RecordFieldValue>>({});
  const [error, setError] = useState<string | undefined>();
  const [saved, setSaved] = useState(false);
  const [pending, startTransition] = useTransition();
  const openedFor = useRef<string | null>(null);
  const preferences = useDisplayPreferences();

  // Reset when a different row is opened — not on every render, or typing would be
  // wiped by the parent re-rendering underneath.
  useEffect(() => {
    if (record && openedFor.current !== record.id) {
      openedFor.current = record.id;
      setDraft({});
      setError(undefined);
      setSaved(false);
    }
  }, [record]);

  const changed = useMemo(() => Object.keys(draft), [draft]);

  if (!record) return null;

  const valueOf = (field: FieldView): RecordFieldValue =>
    Object.prototype.hasOwnProperty.call(draft, field.key)
      ? draft[field.key]!
      : (record.fields[field.key] ?? null);

  function save() {
    if (!record || changed.length === 0) return;

    const values: Record<string, RecordWriteValue> = {};
    for (const key of changed) {
      const field = fields.find((candidate) => candidate.key === key);
      if (!field || !isEditable(field.type)) continue;
      values[key] = toApiValue(field, draft[key]!);
    }

    const formData = new FormData();
    formData.set('workspace_key', workspaceKey);
    formData.set('collection_key', collectionKey);
    formData.set('record_id', record.id);
    formData.set('values', JSON.stringify(values));

    startTransition(async () => {
      const result = await updateRecordAction({}, formData);
      if (result.error) {
        setError(result.error);
        setSaved(false);
      } else {
        setError(undefined);
        setSaved(true);
        setDraft({});
      }
    });
  }

  function remove() {
    if (!record) return;
    const formData = new FormData();
    formData.set('workspace_key', workspaceKey);
    formData.set('collection_key', collectionKey);
    formData.append('record_id', record.id);

    startTransition(async () => {
      const result = await deleteRecordsAction({}, formData);
      if (result.error) setError(result.error);
      else onClose();
    });
  }

  return (
    <DrawerRoot
      open
      size="md"
      onOpenChange={(event) => {
        if (!event.open) onClose();
      }}
    >
      {/*
        `backdrop={false}`: the table is supposed to stay visible behind the drawer, and
        a dimmed overlay is exactly what would hide it. The snippet renders a backdrop by
        default, so this has to be turned off rather than merely left out.
      */}
      <DrawerContent backdrop={false} borderLeftWidth="1px" borderColor="border">
        <DrawerHeader borderBottomWidth="1px" borderColor="border">
          <DrawerTitle display="flex" alignItems="center" gap={2}>
            Record
            <Badge size="sm" variant="subtle" fontFamily="mono">
              #{record.id}
            </Badge>
          </DrawerTitle>
        </DrawerHeader>
        <DrawerCloseTrigger />

        <DrawerBody>
          <Stack gap={5} pb={4}>
            {error ? <FormAlert>{error}</FormAlert> : null}
            {saved && changed.length === 0 ? <FormAlert status="success">Saved.</FormAlert> : null}

            {fields.length === 0 ? (
              <Text fontSize="sm" color="fg.muted">
                This table has no fields yet. Add one with the + in the table header.
              </Text>
            ) : (
              fields.map((field) => (
                <Field.Root key={field.key} required={field.required}>
                  <Field.Label>
                    {field.name}
                    {field.required ? <Field.RequiredIndicator /> : null}
                  </Field.Label>
                  <FieldInput
                    field={field}
                    value={valueOf(field)}
                    people={people}
                    linkOptions={linkOptions}
                    disabled={pending || !isEditable(field.type)}
                    onChange={(next) => {
                      setSaved(false);
                      setDraft((current) => ({ ...current, [field.key]: next }));
                    }}
                  />
                  {field.unique ? <Field.HelperText>Must be unique.</Field.HelperText> : null}
                </Field.Root>
              ))
            )}

            <Stack gap={0.5} pt={2} fontSize="xs" color="fg.muted">
              <Text>Created {formatInstant(record.created_at, preferences)}</Text>
              <Text>Updated {formatInstant(record.updated_at, preferences)}</Text>
            </Stack>
          </Stack>
        </DrawerBody>

        <DrawerFooter borderTopWidth="1px" borderColor="border" justifyContent="space-between">
          <Button variant="outline" colorPalette="red" size="sm" onClick={remove} loading={pending}>
            <LuTrash2 /> Delete
          </Button>
          <Button size="sm" onClick={save} loading={pending} disabled={changed.length === 0}>
            <LuSave /> Save{changed.length > 0 ? ` (${changed.length})` : ''}
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </DrawerRoot>
  );
}

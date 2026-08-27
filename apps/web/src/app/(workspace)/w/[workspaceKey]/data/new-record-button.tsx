'use client';

import { useState, useTransition } from 'react';
import { Button, Field, Stack } from '@chakra-ui/react';
import { LuPlus } from 'react-icons/lu';
import { FormAlert } from '@/components/form-alert';
import {
  DialogActionTrigger,
  DialogBody,
  DialogCloseTrigger,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogRoot,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { isEditable } from '@/lib/fields';
import type { PeopleIndex } from '@/lib/people';
import type { FieldView, RecordFieldValue, RecordWriteValue } from '@/lib/server/api';
import { FieldInput, toApiValue, type LinkOptions } from './field-input';
import { createRecordAction } from './actions';

/**
 * Creates a record.
 *
 * The form asks for every required field, because `createRecord` enforces required-ness
 * itself — it is checked in the field registry rather than as a `NOT NULL`, and a
 * missing one comes back as a 400 naming the field. Optional fields are offered too, so
 * a record can be finished in one pass instead of created and then immediately opened.
 */
export function NewRecordButton({
  fields,
  workspaceKey,
  collectionKey,
  people,
  linkOptions,
}: {
  fields: FieldView[];
  workspaceKey: string;
  collectionKey: string;
  /** The organisation directory, id to name, for `user` fields and cells. */
  people: PeopleIndex;
  linkOptions: LinkOptions;
}) {
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<Record<string, RecordFieldValue>>({});
  const [error, setError] = useState<string | undefined>();
  const [pending, startTransition] = useTransition();

  // Attachments cannot be set at creation: they are uploaded against a record that
  // already exists, so there is nothing to attach them to yet.
  const writable = fields.filter((field) => isEditable(field.type));

  function submit() {
    const payload: Record<string, RecordWriteValue> = {};
    for (const field of writable) {
      const value = values[field.key];
      // Only send what was filled in. An omitted optional field is left unset rather
      // than explicitly nulled, and an omitted *required* one gets the API's own error.
      if (value === undefined || value === null || value === '') continue;
      payload[field.key] = toApiValue(field, value);
    }

    const formData = new FormData();
    formData.set('workspace_key', workspaceKey);
    formData.set('collection_key', collectionKey);
    formData.set('values', JSON.stringify(payload));

    startTransition(async () => {
      const result = await createRecordAction({}, formData);
      if (result.error) {
        setError(result.error);
      } else {
        setError(undefined);
        setValues({});
        setOpen(false);
      }
    });
  }

  return (
    <DialogRoot
      open={open}
      onOpenChange={(event) => {
        setOpen(event.open);
        if (!event.open) {
          setValues({});
          setError(undefined);
        }
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm" disabled={fields.length === 0}>
          <LuPlus /> New record
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New record</DialogTitle>
        </DialogHeader>
        <DialogCloseTrigger />
        <DialogBody>
          <Stack gap={5} pb={2}>
            {error ? <FormAlert>{error}</FormAlert> : null}
            {writable.map((field) => (
              <Field.Root key={field.key} required={field.required}>
                <Field.Label>
                  {field.name}
                  {field.required ? <Field.RequiredIndicator /> : null}
                </Field.Label>
                <FieldInput
                  field={field}
                  value={values[field.key] ?? null}
                  people={people}
                  linkOptions={linkOptions}
                  disabled={pending}
                  onChange={(next) => setValues((current) => ({ ...current, [field.key]: next }))}
                />
              </Field.Root>
            ))}
          </Stack>
        </DialogBody>
        <DialogFooter>
          <DialogActionTrigger asChild>
            <Button variant="outline" type="button">
              Cancel
            </Button>
          </DialogActionTrigger>
          <Button onClick={submit} loading={pending}>
            Create record
          </Button>
        </DialogFooter>
      </DialogContent>
    </DialogRoot>
  );
}

'use client';

import { useActionState, useState } from 'react';
import { Button, Field, Input, NativeSelect, Stack, Text, Textarea } from '@chakra-ui/react';
import { LuPlus } from 'react-icons/lu';
import { FormAlert } from '@/components/form-alert';
import { Checkbox } from '@/components/ui/checkbox';
import {
  DialogActionTrigger,
  DialogBody,
  DialogCloseTrigger,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogRoot,
  DialogTitle,
} from '@/components/ui/dialog';
import { MenuContent, MenuItem, MenuItemGroup, MenuRoot, MenuTrigger } from '@/components/ui/menu';
import { FIELD_TYPES, FIELD_TYPE_HINTS, FIELD_TYPE_LABELS, allowsUnique } from '@/lib/fields';
import type { CollectionView, FieldType } from '@/lib/server/api';
import { addFieldAction, type MutationState } from './actions';

/**
 * The `+` at the end of the header row.
 *
 * Picking the type first, from a menu, and only then naming the field, is deliberate:
 * the type decides what else has to be asked (choices for a single select, a target
 * table for a link) and it cannot be changed afterwards — the backend raises
 * `FieldTypeChangeNotAllowedError`, so the only way to correct a wrong type is to
 * delete the field and its data. Making the type the first, most prominent decision is
 * the honest way to present something that permanent.
 *
 * The menu lists exactly the ten types the registry implements. Nothing else exists.
 */
export function AddFieldDialog({
  workspaceKey,
  collectionKey,
  collections,
}: {
  workspaceKey: string;
  collectionKey: string;
  collections: CollectionView[];
}) {
  const [type, setType] = useState<FieldType | null>(null);
  const [state, formAction, pending] = useActionState<MutationState, FormData>(addFieldAction, {});

  // Linking a collection to itself is legitimate (a parent task, a manager), so the
  // current table stays in the list.
  const linkTargets = collections;

  return (
    <>
      <MenuRoot onSelect={(event) => setType(event.value as FieldType)}>
        <MenuTrigger asChild>
          <Button variant="ghost" size="xs" aria-label="Add field">
            <LuPlus />
          </Button>
        </MenuTrigger>
        <MenuContent minW="16rem">
          <MenuItemGroup title="Add a field">
            {FIELD_TYPES.map((fieldType) => (
              <MenuItem key={fieldType} value={fieldType}>
                <Stack gap={0}>
                  <Text fontSize="sm">{FIELD_TYPE_LABELS[fieldType]}</Text>
                  <Text fontSize="xs" color="fg.muted">
                    {FIELD_TYPE_HINTS[fieldType]}
                  </Text>
                </Stack>
              </MenuItem>
            ))}
          </MenuItemGroup>
        </MenuContent>
      </MenuRoot>

      <DialogRoot
        open={type !== null}
        onOpenChange={(event) => {
          if (!event.open) setType(null);
        }}
      >
        <DialogContent>
          {type ? (
            <form
              action={(formData) => {
                formAction(formData);
                // The dialog closes optimistically; a failure re-opens nothing but the
                // error stays on the page's alert, and the field list simply will not
                // have changed.
                setType(null);
              }}
            >
              <DialogHeader>
                <DialogTitle>New {FIELD_TYPE_LABELS[type].toLowerCase()} field</DialogTitle>
              </DialogHeader>
              <DialogCloseTrigger />
              <DialogBody>
                <Stack gap={4}>
                  {state.error ? <FormAlert>{state.error}</FormAlert> : null}
                  <input type="hidden" name="workspace_key" value={workspaceKey} />
                  <input type="hidden" name="collection_key" value={collectionKey} />
                  <input type="hidden" name="type" value={type} />

                  <Field.Root required>
                    <Field.Label>
                      Name <Field.RequiredIndicator />
                    </Field.Label>
                    <Input name="name" maxLength={200} autoFocus />
                  </Field.Root>

                  {type === 'single_select' ? (
                    <Field.Root required>
                      <Field.Label>
                        Choices <Field.RequiredIndicator />
                      </Field.Label>
                      <Textarea name="choices" rows={4} placeholder={'Open\nIn progress\nClosed'} />
                      <Field.HelperText>One per line.</Field.HelperText>
                    </Field.Root>
                  ) : null}

                  {type === 'relationship' ? (
                    <Field.Root required>
                      <Field.Label>
                        Links to <Field.RequiredIndicator />
                      </Field.Label>
                      <NativeSelect.Root>
                        <NativeSelect.Field name="related_collection" defaultValue="">
                          <option value="" disabled>
                            Choose a table…
                          </option>
                          {linkTargets.map((collection) => (
                            <option key={collection.key} value={collection.key}>
                              {collection.name}
                            </option>
                          ))}
                        </NativeSelect.Field>
                        <NativeSelect.Indicator />
                      </NativeSelect.Root>
                      <Field.HelperText>
                        A link is a real foreign key, so it cannot cross into a table shared from
                        another workspace.
                      </Field.HelperText>
                    </Field.Root>
                  ) : null}

                  <Stack gap={2}>
                    <Checkbox name="required">Required</Checkbox>
                    {allowsUnique(type) ? <Checkbox name="unique">Must be unique</Checkbox> : null}
                  </Stack>

                  <Text fontSize="xs" color="fg.muted">
                    A field&apos;s type cannot be changed later — only its name.
                  </Text>
                </Stack>
              </DialogBody>
              <DialogFooter>
                <DialogActionTrigger asChild>
                  <Button variant="outline" type="button">
                    Cancel
                  </Button>
                </DialogActionTrigger>
                <Button type="submit" loading={pending}>
                  Add field
                </Button>
              </DialogFooter>
            </form>
          ) : null}
        </DialogContent>
      </DialogRoot>
    </>
  );
}

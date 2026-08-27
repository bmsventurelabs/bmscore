'use client';

import { useActionState, useState } from 'react';
import { Badge, Button, Field, Flex, Input, NativeSelect, Stack, Text } from '@chakra-ui/react';
import { LuPlus, LuX } from 'react-icons/lu';
import { FormAlert } from '@/components/form-alert';
import { Checkbox } from '@/components/ui/checkbox';
import type { CollectionView, WorkflowTriggerView } from '@/lib/server/api';
import { createTriggerAction, deleteTriggerAction, type AutomationState } from './actions';

/** The four the backend registers. `record.deleted` is an event, but not a trigger. */
const TRIGGER_TYPES = ['manual', 'record.created', 'record.updated', 'schedule'] as const;
type TriggerType = (typeof TRIGGER_TYPES)[number];

const TRIGGER_LABELS: Record<TriggerType, string> = {
  manual: 'Run manually',
  'record.created': 'When a record is created',
  'record.updated': 'When a record is updated',
  schedule: 'On a schedule',
};

const TRIGGER_HINTS: Record<TriggerType, string> = {
  manual: 'Somebody presses Run. No configuration.',
  'record.created': 'Fires once for each new record in the chosen table.',
  'record.updated': 'Fires when a record changes. Narrow it to specific fields below.',
  schedule: 'Fires on an EventBridge schedule expression.',
};

/**
 * The trigger node's configuration.
 *
 * Triggers are rows of their own, not steps in the definition, so everything here saves
 * immediately rather than joining the draft the canvas is holding — pressing Save on the
 * definition has nothing to do with these, and pretending otherwise would lose them.
 *
 * An automation can carry more than one, which is why this is a list and not a single
 * picker: "every morning, and also whenever somebody files one" is two triggers.
 */
export function TriggerProperties({
  workspaceKey,
  workflowKey,
  triggers,
  collections,
  canEdit,
}: {
  workspaceKey: string;
  workflowKey: string;
  triggers: WorkflowTriggerView[];
  collections: CollectionView[];
  canEdit: boolean;
}) {
  const [type, setType] = useState<TriggerType>('manual');
  const [collectionKey, setCollectionKey] = useState('');
  const [createState, createAction, creating] = useActionState<AutomationState, FormData>(
    createTriggerAction,
    {},
  );
  const [deleteState, deleteAction] = useActionState<AutomationState, FormData>(
    deleteTriggerAction,
    {},
  );

  const collection = collections.find((candidate) => candidate.key === collectionKey);

  return (
    <Stack gap={5} p={4}>
      <Stack gap={1}>
        <Text fontSize="sm" fontWeight="semibold">
          Trigger
        </Text>
        <Text fontSize="xs" color="fg.muted">
          What starts this automation. Every automation begins here.
        </Text>
      </Stack>

      {createState.error ? <FormAlert>{createState.error}</FormAlert> : null}
      {deleteState.error ? <FormAlert>{deleteState.error}</FormAlert> : null}

      <Stack gap={2}>
        {triggers.length === 0 ? (
          <Text fontSize="sm" color="fg.subtle">
            No trigger yet — this automation can only be started by another one until you add a way
            in.
          </Text>
        ) : (
          triggers.map((trigger) => (
            <Flex
              key={trigger.id}
              align="flex-start"
              justify="space-between"
              gap={2}
              borderWidth="1px"
              borderColor="border"
              borderRadius="l2"
              p={2.5}
            >
              <Stack gap={1} minW={0}>
                <Flex align="center" gap={2}>
                  <Text fontSize="sm" fontWeight="medium">
                    {TRIGGER_LABELS[trigger.triggerType] ?? trigger.triggerType}
                  </Text>
                  {trigger.isEnabled ? null : (
                    <Badge size="sm" colorPalette="gray">
                      disabled
                    </Badge>
                  )}
                </Flex>
                <TriggerSummary trigger={trigger} collections={collections} />
              </Stack>

              {canEdit ? (
                <form action={deleteAction}>
                  <input type="hidden" name="workspace_key" value={workspaceKey} />
                  <input type="hidden" name="workflow_key" value={workflowKey} />
                  <input type="hidden" name="trigger_id" value={trigger.id} />
                  <Button type="submit" size="xs" variant="ghost" aria-label="Remove trigger">
                    <LuX />
                  </Button>
                </form>
              ) : null}
            </Flex>
          ))
        )}
      </Stack>

      {canEdit ? (
        <form action={createAction}>
          <input type="hidden" name="workspace_key" value={workspaceKey} />
          <input type="hidden" name="workflow_key" value={workflowKey} />

          <Stack gap={4} borderTopWidth="1px" borderColor="border" pt={4}>
            <Field.Root>
              <Field.Label>Add a trigger</Field.Label>
              <NativeSelect.Root size="sm">
                <NativeSelect.Field
                  name="trigger_type"
                  value={type}
                  onChange={(event) => setType(event.target.value as TriggerType)}
                >
                  {TRIGGER_TYPES.map((option) => (
                    <option key={option} value={option}>
                      {TRIGGER_LABELS[option]}
                    </option>
                  ))}
                </NativeSelect.Field>
                <NativeSelect.Indicator />
              </NativeSelect.Root>
              <Field.HelperText>{TRIGGER_HINTS[type]}</Field.HelperText>
            </Field.Root>

            {type === 'record.created' || type === 'record.updated' ? (
              <>
                <Field.Root required>
                  <Field.Label>
                    Table <Field.RequiredIndicator />
                  </Field.Label>
                  <NativeSelect.Root size="sm">
                    <NativeSelect.Field
                      name="collection"
                      value={collectionKey}
                      onChange={(event) => setCollectionKey(event.target.value)}
                    >
                      <option value="">Choose a table…</option>
                      {collections.map((option) => (
                        <option key={option.key} value={option.key}>
                          {option.name}
                        </option>
                      ))}
                    </NativeSelect.Field>
                    <NativeSelect.Indicator />
                  </NativeSelect.Root>
                </Field.Root>

                {type === 'record.updated' && collection ? (
                  <Field.Root>
                    <Field.Label>Only when these fields change</Field.Label>
                    <Stack gap={1.5} maxH="12rem" overflowY="auto">
                      {collection.fields.map((field) => (
                        <Checkbox key={field.key} name="fields" value={field.key} size="sm">
                          {field.name}
                        </Checkbox>
                      ))}
                    </Stack>
                    <Field.HelperText>
                      Leave all unticked to fire on any change. This is what stops a &quot;when
                      Status changes&quot; automation running on every edit.
                    </Field.HelperText>
                  </Field.Root>
                ) : null}
              </>
            ) : null}

            {type === 'schedule' ? (
              <>
                <Field.Root required>
                  <Field.Label>
                    Schedule <Field.RequiredIndicator />
                  </Field.Label>
                  <Input
                    size="sm"
                    name="schedule_expression"
                    fontFamily="mono"
                    placeholder="rate(1 day)"
                  />
                  <Field.HelperText>
                    An EventBridge expression — <code>rate(1 day)</code> or{' '}
                    <code>cron(0 6 * * ? *)</code>.
                  </Field.HelperText>
                </Field.Root>
                <Field.Root>
                  <Field.Label>Timezone</Field.Label>
                  <Input size="sm" name="timezone" placeholder="Africa/Johannesburg" />
                </Field.Root>
              </>
            ) : null}

            <Button
              type="submit"
              size="sm"
              variant="outline"
              loading={creating}
              alignSelf="flex-start"
            >
              <LuPlus /> Add trigger
            </Button>
          </Stack>
        </form>
      ) : null}
    </Stack>
  );
}

function TriggerSummary({
  trigger,
  collections,
}: {
  trigger: WorkflowTriggerView;
  collections: CollectionView[];
}) {
  const parts: string[] = [];

  if (trigger.config.collection) {
    const collection = collections.find((c) => c.key === trigger.config.collection);
    parts.push(collection?.name ?? trigger.config.collection);
  }
  if (trigger.config.fields?.length) {
    parts.push(`fields: ${trigger.config.fields.join(', ')}`);
  }
  if (trigger.config.schedule_expression) parts.push(trigger.config.schedule_expression);
  if (trigger.config.timezone) parts.push(trigger.config.timezone);

  if (parts.length === 0) return null;
  return (
    <Text fontSize="xs" color="fg.muted" truncate>
      {parts.join(' · ')}
    </Text>
  );
}

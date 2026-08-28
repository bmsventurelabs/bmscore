'use client';

import { useActionState } from 'react';
import { Badge, Button, Card, Flex, Stack, Table, Text } from '@chakra-ui/react';
import { LuRotateCcw, LuTrash2 } from 'react-icons/lu';
import { EmptyState } from '@/components/empty-state';
import { FormAlert } from '@/components/form-alert';
import { useDisplayPreferences } from '@/components/display-preferences';
import { formatInstant } from '@/lib/format';
import type { DeletedRecordView, SchemaTrashView } from '@/lib/server/api';
import {
  restoreCollectionAction,
  restoreFieldAction,
  restoreRecordAction,
  type RestoreState,
} from './actions';

export interface DeletedRecordGroup {
  collectionKey: string;
  collectionName: string;
  records: DeletedRecordView[];
}

/**
 * What is in this workspace's trash, and the one button that matters.
 *
 * Three lists, in the order somebody looks for things: records first, because they are
 * what people delete by accident; then tables and fields, which are rarer and heavier.
 *
 * **Nothing here can purge.** The only way something leaves for good is the retention
 * window passing, and that is stated in the copy rather than left for somebody to
 * discover — a trash that looks like it has a "delete forever" button and does not is
 * worse than one that explains itself.
 */
export function TrashPanel({
  workspaceKey,
  recordGroups,
  schema,
  retentionDays,
  canAdminister,
}: {
  workspaceKey: string;
  recordGroups: DeletedRecordGroup[];
  schema: SchemaTrashView | null;
  retentionDays: number;
  canAdminister: boolean;
}) {
  const [recordState, restoreRecord] = useActionState<RestoreState, FormData>(
    restoreRecordAction,
    {},
  );
  const [collectionState, restoreCollection] = useActionState<RestoreState, FormData>(
    restoreCollectionAction,
    {},
  );
  const [fieldState, restoreField] = useActionState<RestoreState, FormData>(
    restoreFieldAction,
    {},
  );

  const preferences = useDisplayPreferences();
  const when = (iso: string) => formatInstant(iso, preferences);

  // The three actions cannot fire at once — each is a submit that re-renders the page —
  // so one alert line is enough, and three stacked would leave stale ones on screen.
  const error = recordState.error ?? collectionState.error ?? fieldState.error;
  const message = recordState.message ?? collectionState.message ?? fieldState.message;
  const ok = recordState.ok ?? collectionState.ok ?? fieldState.ok;

  const totalRecords = recordGroups.reduce((sum, group) => sum + group.records.length, 0);
  const empty =
    totalRecords === 0 &&
    (schema === null || (schema.collections.length === 0 && schema.fields.length === 0));

  return (
    <Stack gap={4}>
      {error ? <FormAlert>{error}</FormAlert> : null}
      {ok && message ? <FormAlert status="success">{message}</FormAlert> : null}

      <Card.Root variant="subtle">
        <Card.Body>
          <Text fontSize="sm" color="fg.muted">
            Deleted items stay here for <strong>{retentionDays} days</strong> and are then
            destroyed for good. There is no button for that — the wait is what makes putting
            something back possible, and nothing here can shorten it.
          </Text>
        </Card.Body>
      </Card.Root>

      {empty ? (
        <EmptyState
          icon={<LuTrash2 />}
          title="The trash is empty"
          description="Records, tables and fields you delete appear here, and can be put back until the retention window passes."
        />
      ) : null}

      {recordGroups.map((group) => (
        <Card.Root key={group.collectionKey}>
          <Card.Header>
            <Card.Title fontSize="md">
              {group.collectionName}{' '}
              <Badge size="sm" variant="subtle" ml={1}>
                {group.records.length}
              </Badge>
            </Card.Title>
            <Card.Description>Deleted rows, most recent first.</Card.Description>
          </Card.Header>
          <Card.Body>
            <Table.Root size="sm">
              <Table.Body>
                {group.records.map((record) => (
                  <Table.Row key={record.id}>
                    <Table.Cell>
                      <Text fontSize="sm">
                        {/*
                          The label field where the collection has one, and the id where
                          it does not. Showing a bare id is honest: the alternative is
                          re-hydrating a row that is on its way to being destroyed.
                        */}
                        {record.label ?? `Record ${record.id}`}
                      </Text>
                    </Table.Cell>
                    <Table.Cell width="14rem">
                      <Text fontSize="xs" color="fg.muted">
                        {when(record.deleted_at)}
                      </Text>
                    </Table.Cell>
                    <Table.Cell width="9rem" textAlign="end">
                      <form action={restoreRecord}>
                        <input type="hidden" name="workspace_key" value={workspaceKey} />
                        <input type="hidden" name="collection_key" value={group.collectionKey} />
                        <input type="hidden" name="record_id" value={record.id} />
                        <Button type="submit" size="xs" variant="outline">
                          <LuRotateCcw /> Restore
                        </Button>
                      </form>
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Root>
          </Card.Body>
        </Card.Root>
      ))}

      {schema && schema.collections.length > 0 ? (
        <Card.Root>
          <Card.Header>
            <Card.Title fontSize="md">Deleted tables</Card.Title>
            <Card.Description>
              Restoring a table brings back the fields that were deleted with it.
            </Card.Description>
          </Card.Header>
          <Card.Body>
            <Table.Root size="sm">
              <Table.Body>
                {schema.collections.map((collection) => (
                  <Table.Row key={collection.key}>
                    <Table.Cell>
                      <Text fontSize="sm" fontWeight="medium">
                        {collection.name}
                      </Text>
                      <Text fontSize="xs" color="fg.muted">
                        {collection.field_count === 1
                          ? '1 field'
                          : `${collection.field_count} fields`}
                      </Text>
                    </Table.Cell>
                    <Table.Cell width="14rem">
                      <Text fontSize="xs" color="fg.muted">
                        {when(collection.deleted_at)}
                      </Text>
                    </Table.Cell>
                    <Table.Cell width="9rem" textAlign="end">
                      {canAdminister ? (
                        <form action={restoreCollection}>
                          <input type="hidden" name="workspace_key" value={workspaceKey} />
                          <input type="hidden" name="collection_key" value={collection.key} />
                          <Button type="submit" size="xs" variant="outline">
                            <LuRotateCcw /> Restore
                          </Button>
                        </form>
                      ) : null}
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Root>
          </Card.Body>
        </Card.Root>
      ) : null}

      {schema && schema.fields.length > 0 ? (
        <Card.Root>
          <Card.Header>
            <Card.Title fontSize="md">Deleted fields</Card.Title>
            <Card.Description>
              The column was kept, so restoring a field brings its data back with it.
            </Card.Description>
          </Card.Header>
          <Card.Body>
            <Table.Root size="sm">
              <Table.Body>
                {schema.fields.map((field) => (
                  <Table.Row key={`${field.collection_key}.${field.key}`}>
                    <Table.Cell>
                      <Text fontSize="sm" fontWeight="medium">
                        {field.name}
                      </Text>
                      <Flex gap={2} align="center">
                        <Text fontSize="xs" color="fg.muted">
                          {field.collection_key}
                        </Text>
                        <Badge size="sm" variant="subtle">
                          {field.type}
                        </Badge>
                      </Flex>
                    </Table.Cell>
                    <Table.Cell width="14rem">
                      <Text fontSize="xs" color="fg.muted">
                        {when(field.deleted_at)}
                      </Text>
                    </Table.Cell>
                    <Table.Cell width="9rem" textAlign="end">
                      {canAdminister ? (
                        <form action={restoreField}>
                          <input type="hidden" name="workspace_key" value={workspaceKey} />
                          <input type="hidden" name="collection_key" value={field.collection_key} />
                          <input type="hidden" name="field_key" value={field.key} />
                          <Button type="submit" size="xs" variant="outline">
                            <LuRotateCcw /> Restore
                          </Button>
                        </form>
                      ) : null}
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Root>
          </Card.Body>
        </Card.Root>
      ) : null}
    </Stack>
  );
}

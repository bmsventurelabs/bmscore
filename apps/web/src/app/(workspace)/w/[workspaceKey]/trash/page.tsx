import type { Metadata } from 'next';
import { Stack } from '@chakra-ui/react';
import { PageHeader } from '@/components/page-header';
import { ApiRequestError, api, type SchemaTrashView } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';
import { TrashPanel, type DeletedRecordGroup } from './trash-panel';

export const metadata: Metadata = { title: 'Trash · bmscore' };

/**
 * Matches `TRASH_RETENTION_DAYS` in `@bmscore/events`.
 *
 * Restated rather than imported: `apps/web` is a pure HTTP client and never imports a
 * `@bmscore/*` package. That makes this a second definition of one number, so it is
 * named and pointed at its source — the alternative is a route returning a constant,
 * which is more machinery than a fortnight deserves.
 */
const RETENTION_DAYS = 14;

export default async function TrashPage({
  params,
}: {
  params: Promise<{ workspaceKey: string }>;
}) {
  const { workspaceKey } = await params;
  const { session, selected } = await resolveOrganisation(`/w/${workspaceKey}/trash`);
  const organisationId = selected.organisation_id;

  // Deleted tables and fields need workspace admin. An ordinary member still gets the
  // records half — they can delete a row, so they must be able to undo one — and simply
  // does not see a section they could not act on.
  let schema: SchemaTrashView | null = null;
  try {
    schema = await api.getSchemaTrash(session, organisationId, workspaceKey);
  } catch (error) {
    if (!(error instanceof ApiRequestError)) throw error;
  }

  const { collections } = await api.listCollections(session, organisationId, workspaceKey);

  // One request per collection. There is no cross-collection trash query, and adding
  // one would mean a route that unions over every backing table in the workspace — more
  // machinery than a page somebody opens after a mistake is worth.
  const groups: DeletedRecordGroup[] = (
    await Promise.all(
      collections
        .filter((collection) => !collection.is_system)
        .map(async (collection) => {
          const result = await api
            .listDeletedRecords(session, organisationId, workspaceKey, collection.key)
            .catch((error: unknown) => {
              if (error instanceof ApiRequestError) return { records: [] };
              throw error;
            });

          return {
            collectionKey: collection.key,
            collectionName: collection.name,
            records: result.records,
          };
        }),
    )
  ).filter((group) => group.records.length > 0);

  return (
    <Stack gap={6}>
      <PageHeader
        title="Trash"
        description="Deleted records, tables and fields — and how to put them back."
      />
      <TrashPanel
        workspaceKey={workspaceKey}
        recordGroups={groups}
        schema={schema}
        retentionDays={RETENTION_DAYS}
        canAdminister={schema !== null}
      />
    </Stack>
  );
}

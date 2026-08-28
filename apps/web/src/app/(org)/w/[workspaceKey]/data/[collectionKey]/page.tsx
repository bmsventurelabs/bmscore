import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { EditorHeader, EditorSurface } from '@/components/editor';
import { labelFieldKey } from '@/lib/fields';
import { ApiRequestError, api, type LinkedRecord } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';
import { resolveCollections } from '@/lib/server/collections';
import { resolveDirectory } from '@/lib/server/profile';
import { parseView, toQuery, type TableSearchParams } from '@/lib/table-view';
import { AddFieldDialog } from '../add-field-dialog';
import type { LinkOptions } from '../field-input';
import { NewRecordButton } from '../new-record-button';
import { TransferMenu } from '../transfer-menu';
import { RecordGrid } from '../record-grid';
import { ViewToolbar } from '../view-toolbar';

export const metadata: Metadata = { title: 'Data · bmscore' };

export default async function CollectionPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceKey: string; collectionKey: string }>;
  searchParams: Promise<TableSearchParams>;
}) {
  const { workspaceKey, collectionKey } = await params;
  const view = parseView(await searchParams);

  const basePath = `/w/${encodeURIComponent(workspaceKey)}/data/${encodeURIComponent(collectionKey)}`;
  const { session, selected } = await resolveOrganisation(basePath);
  const organisationId = selected.organisation_id;

  // Deduped with the layout's table list; the same array, not a second request.
  const collections = await resolveCollections(session, organisationId, workspaceKey);
  const collection = collections.find((candidate) => candidate.key === collectionKey);
  if (!collection) notFound();

  // A filter naming a field that has since been deleted, or an operator its type does
  // not allow, is a 400. That is the API being strict about a query it cannot honour,
  // not a broken page — show the table unfiltered and say what happened.
  let page;
  let queryError: string | undefined;
  try {
    page = await api.queryRecords(
      session,
      organisationId,
      workspaceKey,
      collectionKey,
      toQuery(view),
    );
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 400) {
      queryError = error.message;
      page = await api.queryRecords(session, organisationId, workspaceKey, collectionKey, {
        limit: 50,
      });
    } else {
      throw error;
    }
  }

  const canEditSchema = selected.role === 'owner' || selected.role === 'admin';

  // The organisation directory, not the workspace member list. Two reasons, and the
  // second is the one that changed: a `user` field holds an *organisation* member, so
  // the directory is the correct set to pick from — and it is readable by everyone,
  // whereas listing workspace members needs workspace admin, which left ordinary
  // members typing raw Cognito ids into a text box.
  //
  // It is also what turns a `user` cell into a name: one request per page, rather than
  // a lookup per row.
  const people = await resolveDirectory(session, organisationId);

  // Candidates for each link field, so the drawer can offer a picker rather than ask
  // for a record id. One query per relationship field — the label is derived the same
  // way the API derives it, so a record reads identically in the cell and in the picker.
  const linkOptions: LinkOptions = {};
  for (const field of collection.fields) {
    if (field.type !== 'relationship' || !field.related_collection) continue;
    const target = collections.find((candidate) => candidate.key === field.related_collection);
    try {
      const candidates = await api.queryRecords(
        session,
        organisationId,
        workspaceKey,
        field.related_collection,
        { limit: 200 },
      );
      const labelKey = target ? labelFieldKey(target.fields) : undefined;
      linkOptions[field.key] = candidates.records.map((record): LinkedRecord => ({
        id: record.id,
        label: labelKey ? (record.fields[labelKey] as string | null) : null,
      }));
    } catch {
      // A link into a table this user cannot read leaves the picker empty rather than
      // failing the page; the links already on the record still show.
      linkOptions[field.key] = [];
    }
  }

  /*
    Three regions: the table list, the surface, and the surface's own scrolling body.

    `EditorSurface` owns the full-height contract — header and toolbar fixed, body
    `flex: 1; min-height: 0` — so this page no longer measures anything. The table runs
    edge to edge inside that body, which is what makes it read as a data surface rather
    than a document with a grid in it.
  */
  return (
    <EditorSurface.Root scroll="contain">
      <EditorHeader
        title={collection.name}
        subtitle={collection.description ?? undefined}
        actions={
          <>
            <TransferMenu workspaceKey={workspaceKey} collectionKey={collectionKey} />
            <NewRecordButton
              fields={collection.fields}
              workspaceKey={workspaceKey}
              collectionKey={collectionKey}
              people={people}
              linkOptions={linkOptions}
            />
          </>
        }
      />

      <ViewToolbar
        fields={collection.fields}
        view={view}
        basePath={basePath}
        trailing={
          canEditSchema ? (
            <AddFieldDialog
              workspaceKey={workspaceKey}
              collectionKey={collectionKey}
              collections={collections}
            />
          ) : null
        }
      />

      <EditorSurface.Body>
        <RecordGrid
          page={page}
          fields={collection.fields}
          view={view}
          basePath={basePath}
          workspaceKey={workspaceKey}
          collectionKey={collectionKey}
          people={people}
          linkOptions={linkOptions}
          queryError={queryError}
        />
      </EditorSurface.Body>
    </EditorSurface.Root>
  );
}

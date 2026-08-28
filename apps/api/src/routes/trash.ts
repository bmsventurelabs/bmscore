/**
 * The trash — what was deleted, and how to get it back.
 *
 * Every route here is the counterpart of a `DELETE` elsewhere in the API, and the whole
 * group exists because those deletes stopped being final. Three rules shape it:
 *
 *   **Reading the trash needs what deleting needed.** Deleting a record needs write
 *   access to its workspace, so listing and restoring deleted records needs the same;
 *   deleting a collection or a field needs workspace admin, so the schema trash needs
 *   that. Anything looser would turn the trash into a way to read data somebody could
 *   not otherwise reach — a deleted record is still the tenant's data.
 *
 *   **There is no purge route.** Records are purged by the sweep once the retention
 *   window has passed, and collections and fields are purged by an operator. Neither is
 *   a button, because neither is reversible and the window is what makes soft delete
 *   worth having. `SchemaManager.purgeCollection` exists and is deliberately not
 *   reachable from HTTP.
 *
 *   **A restore can legitimately fail.** A unique value taken since, a key reused, a
 *   collection restored over a live one — all real states, all refused with a message
 *   that names the collision rather than a generic 409.
 */
import type { FastifyPluginAsync } from 'fastify';
import type { AppContext } from '../context.js';
import { WORKSPACE_ADMIN_ROLES, resolveWorkspace } from '../tenant-access.js';

interface WorkspaceParams {
  organisationId: string;
  workspaceKey: string;
}
interface CollectionParams extends WorkspaceParams {
  collectionKey: string;
}
interface RecordParams extends CollectionParams {
  recordId: string;
}
interface FieldParams extends CollectionParams {
  fieldKey: string;
}

export const trashRoutes = (context: AppContext): FastifyPluginAsync =>
  async function routes(fastify) {
    const auth = { preHandler: fastify.requireAuth };
    const base = '/organisations/:organisationId/workspaces/:workspaceKey';

    /**
     * Deleted collections and fields.
     *
     * Workspace admin, matching what deleting one costs. A member who cannot drop a
     * collection has no reason to see the list of dropped ones.
     */
    fastify.get<{ Params: WorkspaceParams }>(`${base}/trash`, auth, async (request) => {
      const { scope } = await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
        WORKSPACE_ADMIN_ROLES,
      );

      const trash = await context.schemaManager.listTrash(scope);

      return {
        collections: trash.collections.map((collection) => ({
          key: collection.key,
          name: collection.name,
          field_count: collection.fieldCount,
          deleted_at: collection.deletedAt.toISOString(),
        })),
        fields: trash.fields.map((field) => ({
          collection_key: field.collectionKey,
          key: field.key,
          name: field.name,
          type: field.fieldType,
          deleted_at: field.deletedAt.toISOString(),
        })),
      };
    });

    /**
     * Deleted records of one collection.
     *
     * Ordinary workspace access, not admin: deleting a record is an everyday act by an
     * everyday member, so undoing it must be too. Anything stricter would mean the
     * person who made the mistake cannot fix it.
     */
    fastify.get<{ Params: CollectionParams }>(
      `${base}/collections/:collectionKey/trash`,
      auth,
      async (request) => {
        const { scope } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
        );

        const records = await context.recordEngine.listDeletedRecords(
          scope,
          request.params.collectionKey,
        );

        return { records };
      },
    );

    fastify.post<{ Params: RecordParams }>(
      `${base}/collections/:collectionKey/records/:recordId/restore`,
      auth,
      async (request) => {
        const { scope, mutation } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
        );

        const record = await context.recordEngine.restoreRecord(
          scope,
          request.params.collectionKey,
          request.params.recordId,
          mutation,
        );

        return { record };
      },
    );

    fastify.post<{ Params: CollectionParams }>(
      `${base}/collections/:collectionKey/restore`,
      auth,
      async (request, reply) => {
        const { scope, mutation } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
          WORKSPACE_ADMIN_ROLES,
        );

        await context.schemaManager.restoreCollection(
          scope,
          request.params.collectionKey,
          mutation,
        );

        return reply.status(204).send();
      },
    );

    fastify.post<{ Params: FieldParams }>(
      `${base}/collections/:collectionKey/fields/:fieldKey/restore`,
      auth,
      async (request, reply) => {
        const { scope, mutation } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
          WORKSPACE_ADMIN_ROLES,
        );

        await context.schemaManager.restoreField(
          scope,
          request.params.collectionKey,
          request.params.fieldKey,
          mutation,
        );

        return reply.status(204).send();
      },
    );
  };

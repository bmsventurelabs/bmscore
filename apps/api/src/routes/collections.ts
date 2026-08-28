/**
 * Collection and field routes — the schema half of the dynamic system of record
 * (plan.md §13, §15).
 *
 * These are the endpoints that let a business build its own operational system without
 * a redeployment: a POST here runs real DDL against the tenant's own database.
 */
import type { FastifyPluginAsync } from 'fastify';
import {
  CreateCollectionSchema,
  NewFieldSchema,
  RenameSchema,
  type CollectionMetadata,
  type FieldMetadata,
} from '@bmscore/records';
import type { AppContext } from '../context.js';
import { SCHEMA_ROLES, resolveWorkspace } from '../tenant-access.js';

interface OrganisationParams {
  organisationId: string;
  workspaceKey: string;
}
interface CollectionParams extends OrganisationParams {
  collectionKey: string;
}
interface FieldParams extends CollectionParams {
  fieldKey: string;
}

export const collectionRoutes = (context: AppContext): FastifyPluginAsync =>
  async function routes(fastify) {
    const auth = { preHandler: fastify.requireAuth };

    fastify.get<{ Params: OrganisationParams }>(
      '/organisations/:organisationId/workspaces/:workspaceKey/collections',
      auth,
      async (request) => {
        const { scope } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
        );
        const collections = await context.schemaManager.listCollections(scope);
        return { collections: collections.map((collection) => toView(collection, collections)) };
      },
    );

    fastify.post<{ Params: OrganisationParams }>(
      '/organisations/:organisationId/workspaces/:workspaceKey/collections',
      auth,
      async (request, reply) => {
        const { scope, mutation } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
          SCHEMA_ROLES,
        );
        const body = CreateCollectionSchema.parse(request.body);

        const created = await context.schemaManager.createCollection(scope, body, mutation);
        const all = await context.schemaManager.listCollections(scope);

        return reply.status(201).send({ collection: toView(created, all) });
      },
    );

    fastify.get<{ Params: CollectionParams }>(
      '/organisations/:organisationId/workspaces/:workspaceKey/collections/:collectionKey',
      auth,
      async (request) => {
        const { scope } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
        );
        const all = await context.schemaManager.listCollections(scope);
        const collection = await context.schemaManager.getCollection(
          scope,
          request.params.collectionKey,
        );
        return { collection: toView(collection, all) };
      },
    );

    fastify.patch<{ Params: CollectionParams }>(
      '/organisations/:organisationId/workspaces/:workspaceKey/collections/:collectionKey',
      auth,
      async (request) => {
        const { scope, mutation } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
          SCHEMA_ROLES,
        );
        const body = RenameSchema.parse(request.body);

        const updated = await context.schemaManager.renameCollection(
          scope,
          request.params.collectionKey,
          body,
          mutation,
        );
        const all = await context.schemaManager.listCollections(scope);
        return { collection: toView(updated, all) };
      },
    );

    fastify.delete<{ Params: CollectionParams }>(
      '/organisations/:organisationId/workspaces/:workspaceKey/collections/:collectionKey',
      auth,
      async (request, reply) => {
        const { scope, mutation } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
          SCHEMA_ROLES,
        );
        await context.schemaManager.deleteCollection(scope, request.params.collectionKey, mutation);
        return reply.status(204).send();
      },
    );

    fastify.post<{ Params: CollectionParams }>(
      '/organisations/:organisationId/workspaces/:workspaceKey/collections/:collectionKey/fields',
      auth,
      async (request, reply) => {
        const { scope, mutation } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
          SCHEMA_ROLES,
        );
        const body = NewFieldSchema.parse(request.body);

        const field = await context.schemaManager.addField(
          scope,
          request.params.collectionKey,
          body,
          mutation,
        );
        const all = await context.schemaManager.listCollections(scope);
        return reply.status(201).send({ field: toFieldView(field, all) });
      },
    );

    fastify.patch<{ Params: FieldParams }>(
      '/organisations/:organisationId/workspaces/:workspaceKey/collections/:collectionKey/fields/:fieldKey',
      auth,
      async (request) => {
        const { scope, mutation } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
          SCHEMA_ROLES,
        );
        const body = RenameSchema.parse(request.body);

        const field = await context.schemaManager.renameField(
          scope,
          request.params.collectionKey,
          request.params.fieldKey,
          body,
          mutation,
        );
        const all = await context.schemaManager.listCollections(scope);
        return { field: toFieldView(field, all) };
      },
    );

    fastify.delete<{ Params: FieldParams }>(
      '/organisations/:organisationId/workspaces/:workspaceKey/collections/:collectionKey/fields/:fieldKey',
      auth,
      async (request, reply) => {
        const { scope, mutation } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
          SCHEMA_ROLES,
        );
        await context.schemaManager.deleteField(
          scope,
          request.params.collectionKey,
          request.params.fieldKey,
          mutation,
        );
        return reply.status(204).send();
      },
    );
  };

/**
 * Narrow projection, in the spirit of `toOrganisationView`.
 *
 * `physical_table` and `physical_column` are deliberately absent. The browser addresses
 * everything by key; the generated names are an implementation detail of how the
 * platform stores the data, and publishing them would invite callers to depend on a
 * mapping we want to stay free to change.
 *
 * `id` is the one exception, and it is here for the same reason `WorkspaceSummary`
 * carries one: **a share grant is addressed by collection id**, and the sharing UI has
 * to be able to name a table it did not arrive holding. It is an identifier, not a
 * physical name — it survives a rename, which is the property sharing needs — and it is
 * never authorisation: `POST /shares` re-resolves the caller's tenant and role before it
 * reads this number, so a guessed id from another workspace is refused rather than
 * granted.
 */
export function toView(collection: CollectionMetadata, all: readonly CollectionMetadata[]) {
  return {
    id: collection.id,
    key: collection.key,
    name: collection.name,
    description: collection.description,
    is_system: collection.isSystem,
    fields: collection.fields.map((field) => toFieldView(field, all)),
  };
}

export function toFieldView(field: FieldMetadata, all: readonly CollectionMetadata[]) {
  return {
    key: field.key,
    name: field.name,
    type: field.fieldType,
    required: field.isRequired,
    unique: field.isUnique,
    options: field.options,
    // The browser deals in keys, so translate the internal id of a relationship target.
    related_collection:
      field.relatedCollectionId === null
        ? null
        : (all.find((candidate) => candidate.id === field.relatedCollectionId)?.key ?? null),
    position: field.position,
  };
}

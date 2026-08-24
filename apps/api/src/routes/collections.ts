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
import { SCHEMA_ROLES, resolveTenant } from '../tenant-access.js';

interface OrganisationParams {
  organisationId: string;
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
      '/organisations/:organisationId/collections',
      auth,
      async (request) => {
        const { runtime } = await resolveTenant(context, request, request.params.organisationId);
        const collections = await context.schemaManager.listCollections(runtime);
        return { collections: collections.map((collection) => toView(collection, collections)) };
      },
    );

    fastify.post<{ Params: OrganisationParams }>(
      '/organisations/:organisationId/collections',
      auth,
      async (request, reply) => {
        const { runtime, mutation } = await resolveTenant(
          context,
          request,
          request.params.organisationId,
          SCHEMA_ROLES,
        );
        const body = CreateCollectionSchema.parse(request.body);

        const created = await context.schemaManager.createCollection(runtime, body, mutation);
        const all = await context.schemaManager.listCollections(runtime);

        return reply.status(201).send({ collection: toView(created, all) });
      },
    );

    fastify.get<{ Params: CollectionParams }>(
      '/organisations/:organisationId/collections/:collectionKey',
      auth,
      async (request) => {
        const { runtime } = await resolveTenant(context, request, request.params.organisationId);
        const all = await context.schemaManager.listCollections(runtime);
        const collection = await context.schemaManager.getCollection(
          runtime,
          request.params.collectionKey,
        );
        return { collection: toView(collection, all) };
      },
    );

    fastify.patch<{ Params: CollectionParams }>(
      '/organisations/:organisationId/collections/:collectionKey',
      auth,
      async (request) => {
        const { runtime, mutation } = await resolveTenant(
          context,
          request,
          request.params.organisationId,
          SCHEMA_ROLES,
        );
        const body = RenameSchema.parse(request.body);

        const updated = await context.schemaManager.renameCollection(
          runtime,
          request.params.collectionKey,
          body,
          mutation,
        );
        const all = await context.schemaManager.listCollections(runtime);
        return { collection: toView(updated, all) };
      },
    );

    fastify.delete<{ Params: CollectionParams }>(
      '/organisations/:organisationId/collections/:collectionKey',
      auth,
      async (request, reply) => {
        const { runtime, mutation } = await resolveTenant(
          context,
          request,
          request.params.organisationId,
          SCHEMA_ROLES,
        );
        await context.schemaManager.deleteCollection(
          runtime,
          request.params.collectionKey,
          mutation,
        );
        return reply.status(204).send();
      },
    );

    fastify.post<{ Params: CollectionParams }>(
      '/organisations/:organisationId/collections/:collectionKey/fields',
      auth,
      async (request, reply) => {
        const { runtime, mutation } = await resolveTenant(
          context,
          request,
          request.params.organisationId,
          SCHEMA_ROLES,
        );
        const body = NewFieldSchema.parse(request.body);

        const field = await context.schemaManager.addField(
          runtime,
          request.params.collectionKey,
          body,
          mutation,
        );
        const all = await context.schemaManager.listCollections(runtime);
        return reply.status(201).send({ field: toFieldView(field, all) });
      },
    );

    fastify.patch<{ Params: FieldParams }>(
      '/organisations/:organisationId/collections/:collectionKey/fields/:fieldKey',
      auth,
      async (request) => {
        const { runtime, mutation } = await resolveTenant(
          context,
          request,
          request.params.organisationId,
          SCHEMA_ROLES,
        );
        const body = RenameSchema.parse(request.body);

        const field = await context.schemaManager.renameField(
          runtime,
          request.params.collectionKey,
          request.params.fieldKey,
          body,
          mutation,
        );
        const all = await context.schemaManager.listCollections(runtime);
        return { field: toFieldView(field, all) };
      },
    );

    fastify.delete<{ Params: FieldParams }>(
      '/organisations/:organisationId/collections/:collectionKey/fields/:fieldKey',
      auth,
      async (request, reply) => {
        const { runtime, mutation } = await resolveTenant(
          context,
          request,
          request.params.organisationId,
          SCHEMA_ROLES,
        );
        await context.schemaManager.deleteField(
          runtime,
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
 */
export function toView(collection: CollectionMetadata, all: readonly CollectionMetadata[]) {
  return {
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

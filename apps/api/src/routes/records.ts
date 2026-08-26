/**
 * Record routes — the data half of the dynamic system of record (plan.md §16).
 *
 * Listing is a POST to `/records/query` rather than a GET with query parameters.
 * Filters are a nested structure and Fastify's querystring parser does not decode
 * bracket syntax, so encoding them into a URL would mean inventing a mini-format and
 * a parser for it. A JSON body is the honest shape for a structured query; the
 * trade-off is that the call is not cacheable, which a per-tenant authenticated read
 * would not have been anyway.
 */
import type { FastifyPluginAsync } from 'fastify';
import { BadRequestError } from '@bmscore/shared';
import { ListQuerySchema, RecordValuesSchema, type CollectionMetadata } from '@bmscore/records';
import type { WorkspaceScope } from '@bmscore/workspaces';
import type { AppContext } from '../context.js';
import { resolveWorkspace } from '../tenant-access.js';

interface CollectionParams {
  organisationId: string;
  workspaceKey: string;
  collectionKey: string;
}
interface RecordParams extends CollectionParams {
  recordId: string;
}

export const recordRoutes = (context: AppContext): FastifyPluginAsync =>
  async function routes(fastify) {
    const auth = { preHandler: fastify.requireAuth };
    const base =
      '/organisations/:organisationId/workspaces/:workspaceKey/collections/:collectionKey/records';

    fastify.post<{ Params: CollectionParams }>(`${base}/query`, auth, async (request) => {
      const { scope } = await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
      );
      const query = ListQuerySchema.parse(request.body ?? {});
      return context.recordEngine.listRecords(scope, request.params.collectionKey, query);
    });

    fastify.post<{ Params: CollectionParams }>(base, auth, async (request, reply) => {
      const { scope, mutation } = await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
      );
      const values = RecordValuesSchema.parse(request.body);
      await assertUserFieldsAreMembers(context, scope, request.params.collectionKey, values);

      const record = await context.recordEngine.createRecord(
        scope,
        request.params.collectionKey,
        values,
        mutation,
      );
      return reply.status(201).send({ record });
    });

    fastify.get<{ Params: RecordParams }>(`${base}/:recordId`, auth, async (request) => {
      const { scope } = await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
      );
      const record = await context.recordEngine.getRecord(
        scope,
        request.params.collectionKey,
        request.params.recordId,
      );
      return { record };
    });

    fastify.patch<{ Params: RecordParams }>(`${base}/:recordId`, auth, async (request) => {
      const { scope, mutation } = await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
      );
      const values = RecordValuesSchema.parse(request.body);
      await assertUserFieldsAreMembers(context, scope, request.params.collectionKey, values);

      const record = await context.recordEngine.updateRecord(
        scope,
        request.params.collectionKey,
        request.params.recordId,
        values,
        mutation,
      );
      return { record };
    });

    fastify.delete<{ Params: RecordParams }>(`${base}/:recordId`, auth, async (request, reply) => {
      const { scope, mutation } = await resolveWorkspace(
        context,
        request,
        request.params.organisationId,
        request.params.workspaceKey,
      );
      await context.recordEngine.deleteRecord(
        scope,
        request.params.collectionKey,
        request.params.recordId,
        mutation,
      );
      return reply.status(204).send();
    });
  };

/**
 * A `user` field holds a user id, and the record engine has no idea what a membership
 * is — it lives in the tenant database, while memberships live in the control plane.
 * Checking here keeps that boundary intact while still refusing to store a pointer to
 * someone who is not in this organisation.
 */
async function assertUserFieldsAreMembers(
  context: AppContext,
  scope: WorkspaceScope,
  collectionKey: string,
  values: Record<string, unknown>,
): Promise<void> {
  const collection: CollectionMetadata = await context.schemaManager.getCollection(
    scope,
    collectionKey,
  );

  const userIds = collection.fields
    .filter((field) => field.fieldType === 'user')
    .map((field) => values[field.key])
    .filter((value): value is string => typeof value === 'string' && value.length > 0);

  if (userIds.length === 0) return;

  const checks = await Promise.all(
    [...new Set(userIds)].map(async (userId) => ({
      userId,
      membership: await context.controlPlane.memberships.getMembership(
        userId,
        scope.organisationId,
      ),
    })),
  );

  const strangers = checks.filter((check) => !check.membership).map((check) => check.userId);
  if (strangers.length > 0) {
    throw new BadRequestError(`Not a member of this organisation: ${strangers.join(', ')}`);
  }
}

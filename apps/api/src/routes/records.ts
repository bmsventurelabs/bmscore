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
import type { TenantRuntime } from '@bmscore/tenant-runtime';
import type { AppContext } from '../context.js';
import { resolveTenant } from '../tenant-access.js';

interface CollectionParams {
  organisationId: string;
  collectionKey: string;
}
interface RecordParams extends CollectionParams {
  recordId: string;
}

export const recordRoutes = (context: AppContext): FastifyPluginAsync =>
  async function routes(fastify) {
    const auth = { preHandler: fastify.requireAuth };
    const base = '/organisations/:organisationId/collections/:collectionKey/records';

    fastify.post<{ Params: CollectionParams }>(`${base}/query`, auth, async (request) => {
      const { runtime } = await resolveTenant(context, request, request.params.organisationId);
      const query = ListQuerySchema.parse(request.body ?? {});
      return context.recordEngine.listRecords(runtime, request.params.collectionKey, query);
    });

    fastify.post<{ Params: CollectionParams }>(base, auth, async (request, reply) => {
      const { runtime, mutation } = await resolveTenant(
        context,
        request,
        request.params.organisationId,
      );
      const values = RecordValuesSchema.parse(request.body);
      await assertUserFieldsAreMembers(context, runtime, request.params.collectionKey, values);

      const record = await context.recordEngine.createRecord(
        runtime,
        request.params.collectionKey,
        values,
        mutation,
      );
      return reply.status(201).send({ record });
    });

    fastify.get<{ Params: RecordParams }>(`${base}/:recordId`, auth, async (request) => {
      const { runtime } = await resolveTenant(context, request, request.params.organisationId);
      const record = await context.recordEngine.getRecord(
        runtime,
        request.params.collectionKey,
        request.params.recordId,
      );
      return { record };
    });

    fastify.patch<{ Params: RecordParams }>(`${base}/:recordId`, auth, async (request) => {
      const { runtime, mutation } = await resolveTenant(
        context,
        request,
        request.params.organisationId,
      );
      const values = RecordValuesSchema.parse(request.body);
      await assertUserFieldsAreMembers(context, runtime, request.params.collectionKey, values);

      const record = await context.recordEngine.updateRecord(
        runtime,
        request.params.collectionKey,
        request.params.recordId,
        values,
        mutation,
      );
      return { record };
    });

    fastify.delete<{ Params: RecordParams }>(`${base}/:recordId`, auth, async (request, reply) => {
      const { runtime, mutation } = await resolveTenant(
        context,
        request,
        request.params.organisationId,
      );
      await context.recordEngine.deleteRecord(
        runtime,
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
  runtime: TenantRuntime,
  collectionKey: string,
  values: Record<string, unknown>,
): Promise<void> {
  const collection: CollectionMetadata = await context.schemaManager.getCollection(
    runtime,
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
        runtime.organisationId,
      ),
    })),
  );

  const strangers = checks.filter((check) => !check.membership).map((check) => check.userId);
  if (strangers.length > 0) {
    throw new BadRequestError(`Not a member of this organisation: ${strangers.join(', ')}`);
  }
}

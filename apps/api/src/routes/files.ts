/**
 * File routes (plan.md §19, lines 868-878).
 *
 * Bytes never pass through this API. The browser asks for a ticket, PUTs straight to
 * the tenant's S3 bucket with the presigned URL, then tells us it is done. The API's
 * whole job is authorising the request and keeping the metadata honest.
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { resolveWorkspace } from '../tenant-access.js';

const RequestUploadBody = z.object({
  file_name: z.string().trim().min(1).max(255),
  content_type: z.string().trim().min(1).max(255).optional(),
  record_id: z.string().regex(/^\d+$/).optional(),
});

const CompleteUploadBody = z.object({
  record_id: z.string().regex(/^\d+$/),
});

interface FieldParams {
  organisationId: string;
  workspaceKey: string;
  collectionKey: string;
  fieldKey: string;
}
interface FileParams {
  organisationId: string;
  workspaceKey: string;
  fileId: string;
}

export const fileRoutes = (context: AppContext): FastifyPluginAsync =>
  async function routes(fastify) {
    const auth = { preHandler: fastify.requireAuth };

    fastify.post<{ Params: FieldParams }>(
      '/organisations/:organisationId/workspaces/:workspaceKey/collections/:collectionKey/fields/:fieldKey/uploads',
      auth,
      async (request, reply) => {
        const { scope, mutation } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
        );
        const body = RequestUploadBody.parse(request.body);

        const ticket = await context.files.requestUpload(
          scope,
          {
            collectionKey: request.params.collectionKey,
            fieldKey: request.params.fieldKey,
            fileName: body.file_name,
            contentType: body.content_type,
            recordId: body.record_id,
          },
          mutation,
        );

        return reply.status(201).send(ticket);
      },
    );

    fastify.post<{ Params: FileParams }>(
      '/organisations/:organisationId/workspaces/:workspaceKey/files/:fileId/complete',
      auth,
      async (request) => {
        const { scope, mutation } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
        );
        const body = CompleteUploadBody.parse(request.body);

        const file = await context.files.completeUpload(
          scope,
          request.params.fileId,
          body.record_id,
          mutation,
        );
        return { file };
      },
    );

    fastify.get<{ Params: FileParams }>(
      '/organisations/:organisationId/workspaces/:workspaceKey/files/:fileId/download-url',
      auth,
      async (request) => {
        const { scope } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
        );
        const url = await context.files.getDownloadUrl(scope, request.params.fileId);
        return { download_url: url };
      },
    );

    fastify.delete<{ Params: FileParams }>(
      '/organisations/:organisationId/workspaces/:workspaceKey/files/:fileId',
      auth,
      async (request, reply) => {
        const { scope, mutation } = await resolveWorkspace(
          context,
          request,
          request.params.organisationId,
          request.params.workspaceKey,
        );
        await context.files.deleteFile(scope, request.params.fileId, mutation);
        return reply.status(204).send();
      },
    );
  };

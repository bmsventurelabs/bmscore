/**
 * The one browser-callable JSON endpoint in the Data UI.
 *
 * Everything else is a form action, because the access token lives in an httpOnly
 * cookie and must stay server-side. File upload cannot be: the browser has to receive
 * a presigned URL and then PUT the bytes to S3 itself, which a form post cannot
 * express. This handler keeps the token exactly where it already was — it reads
 * `locals.session` on the server, same as any load function — and hands back only the
 * presigned URL, so the trust boundary is unchanged.
 *
 *   POST  → request an upload ticket
 *   PUT   → confirm the upload landed and attach it to the record
 *   GET   → redirect to a presigned download URL
 */
import { error, json, redirect } from '@sveltejs/kit';
import { ApiRequestError, api } from '$lib/server/api';
import { requireSession } from '$lib/server/guard';
import type { RequestHandler } from './$types';

function organisationOf(url: URL, sessionOrg: string | undefined): string {
  const org = url.searchParams.get('org') ?? sessionOrg;
  if (!org) error(400, 'No organisation selected');
  return org;
}

export const POST: RequestHandler = async ({ locals, request, url, params }) => {
  const session = requireSession(locals.session, url.pathname);
  const org = organisationOf(url, session.organisationId);

  const body = (await request.json()) as {
    field_key?: string;
    file_name?: string;
    content_type?: string;
    record_id?: string;
  };

  if (!body.field_key || !body.file_name) {
    error(400, 'field_key and file_name are required');
  }

  try {
    const ticket = await api.requestUpload(session, org, params.collectionKey, body.field_key, {
      file_name: body.file_name,
      content_type: body.content_type,
      record_id: body.record_id,
    });
    return json(ticket);
  } catch (cause) {
    if (cause instanceof ApiRequestError) error(cause.status, cause.message);
    throw cause;
  }
};

export const PUT: RequestHandler = async ({ locals, request, url }) => {
  const session = requireSession(locals.session, url.pathname);
  const org = organisationOf(url, session.organisationId);

  const body = (await request.json()) as { file_id?: string; record_id?: string };
  if (!body.file_id || !body.record_id) error(400, 'file_id and record_id are required');

  try {
    const result = await api.completeUpload(session, org, body.file_id, body.record_id);
    return json(result);
  } catch (cause) {
    if (cause instanceof ApiRequestError) error(cause.status, cause.message);
    throw cause;
  }
};

export const GET: RequestHandler = async ({ locals, url }) => {
  const session = requireSession(locals.session, url.pathname);
  const org = organisationOf(url, session.organisationId);

  const fileId = url.searchParams.get('download');
  if (!fileId) error(400, 'download is required');

  try {
    const { download_url } = await api.fileDownloadUrl(session, org, fileId);
    // The presigned URL is short-lived and specific to this file, so redirecting the
    // browser straight at S3 avoids streaming the bytes through this tier.
    redirect(303, download_url);
  } catch (cause) {
    if (cause instanceof ApiRequestError) error(cause.status, cause.message);
    throw cause;
  }
};

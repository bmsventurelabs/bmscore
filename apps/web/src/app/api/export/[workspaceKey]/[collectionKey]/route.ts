import { apiStream } from '@/lib/server/api';
import { requireSession } from '@/lib/server/guard';
import { resolveOrganisation } from '@/lib/server/organisation';

/**
 * Downloads one table's export.
 *
 * The second Route Handler in the app, and it exists for the first of the two reasons
 * the streaming one does: **the access token lives in an httpOnly cookie**, so the
 * browser cannot call the API directly, and an `<a href>` is the only way to get the
 * browser's own download machinery — a progress indicator, a Downloads entry, resume on
 * a flaky connection.
 *
 * A Server Action could return the CSV as a string, and then the page would have to
 * build a blob URL and synthesise a click. That holds the whole export in the tab and
 * gives up all three of the above to gain nothing.
 *
 * Deliberately a byte pipe, like the stream handler: the API decides the content type
 * and the filename, and re-deriving either here would be a second place for them to be
 * wrong.
 */
export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ workspaceKey: string; collectionKey: string }> },
): Promise<Response> {
  const session = await requireSession();
  const { workspaceKey, collectionKey } = await params;
  const { selected } = await resolveOrganisation('/home');

  const format = new URL(request.url).searchParams.get('format') === 'json' ? 'json' : 'csv';

  const upstream = await apiStream(
    session,
    `/api/organisations/${selected.organisation_id}/workspaces/${encodeURIComponent(workspaceKey)}/collections/${encodeURIComponent(collectionKey)}/export?format=${format}`,
  );

  if (!upstream.ok) {
    return Response.json(
      { error: 'That export could not be produced.' },
      { status: upstream.status },
    );
  }

  // The API's own headers, passed through. `content-disposition` is what makes the
  // browser download rather than render, and it carries the filename the API chose.
  const headers = new Headers();
  for (const header of ['content-type', 'content-disposition']) {
    const value = upstream.headers.get(header);
    if (value) headers.set(header, value);
  }

  return new Response(upstream.body, { status: 200, headers });
}

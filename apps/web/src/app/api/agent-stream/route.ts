import { apiStream, api } from '@/lib/server/api';
import { requireSession } from '@/lib/server/guard';
import { resolveOrganisation } from '@/lib/server/organisation';

/**
 * Pipes one chat turn from the API to the browser.
 *
 * The only Route Handler in the app, and the only place it departs from
 * server-components-plus-server-actions. Two things force it:
 *
 *  - The access token lives in an httpOnly cookie and must not reach the browser, so
 *    the request cannot be made from client JavaScript.
 *  - The response is `text/event-stream`, and a Server Action returns a value rather
 *    than a stream — the whole point is that the first token arrives long before the
 *    last one exists.
 *
 * It is deliberately a byte pipe. No parsing, no re-framing, no buffering: the API's
 * own event stream is the contract, and anything done to it here is a second place for
 * the format to be wrong.
 */
export const dynamic = 'force-dynamic';

interface StreamRequest {
  workspaceKey?: string;
  agentKey?: string;
  threadId?: string;
  message?: string;
}

export async function POST(request: Request): Promise<Response> {
  const session = await requireSession();

  let body: StreamRequest;
  try {
    body = (await request.json()) as StreamRequest;
  } catch {
    return Response.json({ error: 'Malformed request.' }, { status: 400 });
  }

  const { workspaceKey, agentKey, threadId, message } = body;
  if (!workspaceKey || !agentKey || !threadId || !message?.trim()) {
    return Response.json({ error: 'Missing message details.' }, { status: 400 });
  }

  // The organisation comes from the resolver rather than the request, so the browser
  // cannot name one. The API re-checks membership regardless; this just means a forged
  // body has nothing to forge.
  const { selected } = await resolveOrganisation('/');

  const upstream = await apiStream(
    session,
    api.agentMessagesPath(selected.organisation_id, workspaceKey, agentKey, threadId),
    {
      method: 'POST',
      body: JSON.stringify({ message }),
      // Aborting here is what tells the API to stop generating when the reader goes
      // away, rather than leaving a model writing into a socket nobody reads.
      signal: request.signal,
    },
  );

  if (!upstream.ok || !upstream.body) {
    const text = await upstream.text().catch(() => '');
    const parsed = text ? (JSON.parse(text) as { error?: { message?: string } }) : undefined;
    return Response.json(
      { error: parsed?.error?.message ?? 'The agent could not be reached.' },
      { status: upstream.status },
    );
  }

  return new Response(upstream.body, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      // For any proxy in front of this, which is otherwise free to buffer the whole
      // body and defeat the point.
      'x-accel-buffering': 'no',
    },
  });
}

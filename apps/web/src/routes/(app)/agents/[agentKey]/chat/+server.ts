/**
 * SSE proxy for the Agent Test screen.
 *
 * The browser cannot call the API directly: the access token lives in an httpOnly
 * cookie precisely so client-side JavaScript cannot read it. A form action cannot help
 * either — the whole point is a response that arrives in pieces.
 *
 * So this handler does the one thing that satisfies both: it reads the session
 * server-side, opens the upstream request with the bearer token attached, and returns
 * the upstream body **unread**. Returning `response.body` hands the browser the same
 * stream rather than a copy, so nothing is buffered here and back-pressure still
 * reaches the model — if the reader stops, the upstream socket stops being drained.
 *
 * The trust boundary is unchanged: the token never leaves the server, and the browser
 * receives only the events the API chose to emit.
 */
import { error } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { requireSession } from '$lib/server/guard';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ locals, request, url, params, fetch }) => {
  const session = requireSession(locals.session, url.pathname);
  const org = url.searchParams.get('org') ?? session.organisationId;
  if (!org) error(400, 'No organisation selected');

  const body = (await request.json()) as { thread_id?: string; message?: string };
  if (!body.thread_id || !body.message) error(400, 'A thread and a message are required');

  const base = env.API_BASE_URL ?? 'http://localhost:3000';
  const upstream = await fetch(
    `${base}/api/organisations/${org}/agents/${encodeURIComponent(params.agentKey)}` +
      `/threads/${encodeURIComponent(body.thread_id)}/messages`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${session.accessToken}`,
        accept: 'text/event-stream',
      },
      body: JSON.stringify({ message: body.message }),
    },
  );

  // A refusal (not a member, no such thread, agent unpublished) arrives as JSON with a
  // real status, before the stream opens. Pass it through as-is so the client renders
  // the actual reason instead of an empty stream.
  if (!upstream.ok || !upstream.body) {
    const text = await upstream.text();
    return new Response(text, {
      status: upstream.status,
      headers: { 'content-type': upstream.headers.get('content-type') ?? 'application/json' },
    });
  }

  return new Response(upstream.body, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    },
  });
};

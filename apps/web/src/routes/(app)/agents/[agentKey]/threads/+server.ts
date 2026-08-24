/**
 * Creates a conversation thread for the Test panel.
 *
 * A tiny JSON endpoint rather than a form action because the panel creates a thread
 * lazily, on the first message, without navigating. Same trust boundary as the chat
 * proxy: the token is read from `locals.session` server-side and never sent to the
 * browser.
 */
import { error, json } from '@sveltejs/kit';
import { ApiRequestError, api } from '$lib/server/api';
import { requireSession } from '$lib/server/guard';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ locals, url, params }) => {
  const session = requireSession(locals.session, url.pathname);
  const org = url.searchParams.get('org') ?? session.organisationId;
  if (!org) error(400, 'No organisation selected');

  try {
    const { thread } = await api.createThread(session, org, params.agentKey);
    return json({ thread });
  } catch (cause) {
    if (cause instanceof ApiRequestError) error(cause.status, cause.message);
    throw cause;
  }
};

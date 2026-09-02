import { redirect } from 'next/navigation';
import { ApiRequestError, api } from '@/lib/server/api';
import { requireSession } from '@/lib/server/guard';

/**
 * Where a connector provider sends the browser back after consent.
 *
 * ## Why this lands on web and not on the API
 *
 * **The access token lives in an httpOnly cookie**, the same reason the export and
 * streaming handlers exist. `apps/api` authenticates with `Authorization: Bearer`, and a
 * browser following a 302 from Xero sends no such header — so pointing the redirect URI
 * at the API would 401 on every consent, every time. This handler holds the session,
 * calls the API server-side with the token, and then sends the person somewhere useful.
 *
 * ## Why the path carries no organisation
 *
 * Xero and Sage both require the redirect URI to match a registered value **exactly**,
 * with no wildcards, so a per-tenant path would mean editing the provider's app
 * registration on every signup. The organisation travels in `state` and the API reads it
 * from there.
 *
 * Deliberately outside `(org)`: that layout resolves an organisation from the session and
 * would redirect a person whose current organisation is not the one they were connecting
 * for. The organisation for *this* request is the one named in `state`, which only the
 * API can safely interpret.
 */
export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ connectorKey: string }> },
): Promise<Response> {
  const session = await requireSession();
  const { connectorKey } = await params;
  const query = new URL(request.url).searchParams;

  const state = query.get('state');
  if (!state) {
    redirect(`/integrations?connector_error=${encodeURIComponent('Missing authorisation state')}`);
  }

  try {
    const result = await api.completeConnectorCallback(session, connectorKey, {
      state,
      // Both optional: a person who declines gets `error` and no `code`, and the API
      // turns that into a message naming the provider rather than a generic failure.
      ...(query.get('code') ? { code: query.get('code') as string } : {}),
      ...(query.get('error') ? { error: query.get('error') as string } : {}),
    });

    redirect(
      `/integrations?connected=${encodeURIComponent(connectorKey)}` +
        (result.remoteName ? `&as=${encodeURIComponent(result.remoteName)}` : ''),
    );
  } catch (error) {
    // `redirect` throws by design, so it must not be swallowed as a failure.
    if (error instanceof Error && error.message.includes('NEXT_REDIRECT')) throw error;

    const message =
      error instanceof ApiRequestError ? error.message : 'That connection could not be completed.';
    redirect(`/integrations?connector_error=${encodeURIComponent(message)}`);
  }
}

'use server';

import { revalidatePath } from 'next/cache';
import { api } from './api';
import { resolveOrganisation } from './organisation';

/**
 * Clears the badge.
 *
 * A Server Action rather than a fetch, so the bell needs no client-side data layer at
 * all — and `revalidatePath('/', 'layout')` is what makes the badge update, because the
 * bell is rendered by the layout rather than by the page underneath it.
 */
export async function markAllNotificationsReadAction(): Promise<void> {
  const { session, selected } = await resolveOrganisation('/home');
  await api.markNotificationsRead(session, selected.organisation_id).catch(() => undefined);
  revalidatePath('/', 'layout');
}

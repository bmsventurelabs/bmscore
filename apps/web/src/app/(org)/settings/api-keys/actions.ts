'use server';

import { revalidatePath } from 'next/cache';
import { ApiRequestError, api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';

export interface ApiKeyState {
  error?: string;
  /**
   * The secret, carried back so the page can show it once.
   *
   * It exists in this response and nowhere else — the table holds a SHA-256, nothing
   * logs it, and nothing can retrieve it afterwards. That is stated in three places
   * because it is the one thing about this feature somebody will be surprised by.
   */
  token?: string;
  name?: string;
}

export async function createApiKeyAction(
  _prev: ApiKeyState,
  formData: FormData,
): Promise<ApiKeyState> {
  const name = String(formData.get('name') ?? '').trim();
  const role = String(formData.get('role') ?? 'member') === 'admin' ? 'admin' : 'member';
  const rawDays = String(formData.get('expires_in_days') ?? '').trim();
  const expiresInDays = rawDays === '' ? undefined : Number(rawDays);

  if (!name) return { error: 'Give the key a name so you can recognise it later.' };
  if (expiresInDays !== undefined && !Number.isFinite(expiresInDays)) {
    return { error: 'Expiry must be a number of days, or blank for no expiry.' };
  }

  const { session, selected } = await resolveOrganisation('/settings/api-keys');

  try {
    const result = await api.createApiKey(session, selected.organisation_id, {
      name,
      role,
      ...(expiresInDays === undefined ? {} : { expires_in_days: expiresInDays }),
    });
    revalidatePath('/settings/api-keys');
    return { token: result.token, name };
  } catch (error) {
    if (error instanceof ApiRequestError) return { error: error.message };
    return { error: 'Could not create the key. Please try again.' };
  }
}

export async function revokeApiKeyAction(formData: FormData): Promise<void> {
  const apiKeyId = String(formData.get('api_key_id') ?? '');
  if (!apiKeyId) return;

  const { session, selected } = await resolveOrganisation('/settings/api-keys');
  await api.revokeApiKey(session, selected.organisation_id, apiKeyId).catch(() => undefined);
  revalidatePath('/settings/api-keys');
}

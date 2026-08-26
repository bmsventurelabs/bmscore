'use server';

import { redirect } from 'next/navigation';
import { api, ApiRequestError } from '@/lib/server/api';
import { requireSession } from '@/lib/server/guard';
import { setCurrentOrganisation } from '@/lib/server/session';

export interface NewOrganisationState {
  name?: string;
  planKey?: string;
  capacityPolicy?: string;
  error?: string;
}

/** Anything outside this list falls back to the plan's default rather than erroring. */
const CAPACITY_POLICIES = ['economy', 'standard', 'enterprise'];

export async function createOrganisationAction(
  _prev: NewOrganisationState,
  formData: FormData,
): Promise<NewOrganisationState> {
  const session = await requireSession('/organisations/new');

  const name = String(formData.get('name') ?? '').trim();
  const planKey = String(formData.get('planKey') ?? '').trim();
  const rawCapacity = String(formData.get('capacityPolicy') ?? '').trim();
  const capacityPolicy = CAPACITY_POLICIES.includes(rawCapacity) ? rawCapacity : undefined;

  if (!name) {
    return { name, planKey, capacityPolicy: rawCapacity, error: 'Give your organisation a name.' };
  }

  try {
    const { organisation } = await api.createOrganisation(session, name, {
      ...(planKey ? { planKey } : {}),
      ...(capacityPolicy ? { capacityPolicy } : {}),
    });
    // Set before redirecting so the app shell and the dashboard agree on which
    // organisation is on screen — the cookie is the only thing both can read.
    await setCurrentOrganisation(organisation.organisation_id);
  } catch (error) {
    const message =
      error instanceof ApiRequestError ? error.message : 'Could not create the organisation.';
    return { name, planKey, capacityPolicy: rawCapacity, error: message };
  }

  redirect('/dashboard');
}

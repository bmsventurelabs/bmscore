import { fail, redirect } from '@sveltejs/kit';
import { ApiRequestError, api, type PlanView } from '$lib/server/api';
import { setCurrentOrganisation } from '$lib/server/session';
import { requireSession } from '$lib/server/guard';
import type { Actions, PageServerLoad } from './$types';

/** plan.md §10. The ACU ranges behind these live in `infra/cdk/lib/capacity-policies.ts`. */
const CAPACITY_POLICIES = ['economy', 'standard', 'enterprise'];

/**
 * Shown if the plan catalog cannot be fetched.
 *
 * The picker is a convenience, not a security boundary — the API validates the key
 * again and rejects anything it does not recognise — so degrading to a name-only form
 * beats failing the whole screen because one request did not come back.
 */
const FALLBACK_PLANS: PlanView[] = [];

export const load: PageServerLoad = async ({ locals }) => {
  const session = requireSession(locals.session, '/organisations/new');

  try {
    const { plans } = await api.listPlans(session);
    return { plans };
  } catch {
    return { plans: FALLBACK_PLANS };
  }
};

export const actions: Actions = {
  default: async ({ request, locals, cookies }) => {
    const session = requireSession(locals.session, '/organisations/new');
    const form = await request.formData();
    const name = String(form.get('name') ?? '').trim();
    const planKey = String(form.get('planKey') ?? '').trim() || undefined;
    const requested = String(form.get('capacityPolicy') ?? '').trim();
    // Anything unrecognised falls back to the API's own default rather than being
    // rejected — the field is a convenience, not a security boundary, and the API
    // validates it again regardless.
    const capacityPolicy = CAPACITY_POLICIES.includes(requested) ? requested : undefined;

    // Both failure paths carry the same shape so the page can read `form.name`
    // whichever one it got.
    if (!name) {
      return fail(400, { name, planKey, capacityPolicy, error: 'Give your organisation a name.' });
    }

    let organisationId: string;
    try {
      const result = await api.createOrganisation(session, name, {
        ...(planKey ? { planKey } : {}),
        ...(capacityPolicy ? { capacityPolicy } : {}),
      });
      organisationId = result.organisation.organisation_id;
    } catch (error) {
      const message =
        error instanceof ApiRequestError ? error.message : 'Could not create the organisation.';
      return fail(400, { name, planKey, capacityPolicy, error: message });
    }

    setCurrentOrganisation(cookies, organisationId);
    // Provisioning is asynchronous (plan.md §9) — the dashboard shows its progress.
    redirect(303, `/dashboard?org=${organisationId}`);
  },
};

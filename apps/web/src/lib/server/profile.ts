/**
 * The signed-in user's own profile, and the organisation's directory.
 *
 * Both are `cache()`-deduped per request for the same reason `resolveOrganisation` is:
 * the app shell needs the profile, the page inside it may need it too, and Next.js has
 * no equivalent of SvelteKit's `parent()` for handing loaded data down a layout.
 *
 * ## Why the email cookie is still here
 *
 * It used to be the *only* thing the app knew about the signed-in person, because no
 * API route returned the caller's own profile. `GET /api/me` now does, so the cookie has
 * been demoted to what it always claimed to be: a label, and now also a fast path. If
 * the profile request fails — the API is briefly unreachable, the tenant is mid-deploy —
 * the shell still renders somebody's name instead of an empty menu or an error page.
 * Nothing decides anything from it, exactly as before.
 */
import 'server-only';
import { cache } from 'react';
import { api, type DirectoryUserView, type MeView } from './api';
import { toPeopleIndex, type PeopleIndex } from '../people';
import type { Session } from './session';

/**
 * The caller's profile, or a stand-in built from the session.
 *
 * Never throws. A profile is chrome — it decorates a page rather than being one — and
 * failing a whole route because the account menu could not be labelled would trade a
 * cosmetic degradation for a total one.
 */
export const resolveProfile = cache(async (session: Session): Promise<MeView> => {
  try {
    const { user } = await api.getMe(session);
    return user;
  } catch {
    return {
      user_id: '',
      email: session.email ?? null,
      display_name: null,
      preferences: {},
      compliance: {},
    };
  }
});

/**
 * Everyone in the organisation, indexed by id, ready to hand to a renderer.
 *
 * An empty index on failure, deliberately: `labelFor` then falls back to the id, which
 * is the same degradation as a person the directory has never seen. A table full of rows
 * is worth more than an error page, and the ids it shows are true.
 */
export const resolveDirectory = cache(
  async (session: Session, organisationId: string): Promise<PeopleIndex> => {
    return toPeopleIndex(await listDirectory(session, organisationId));
  },
);

/** The directory as rows rather than an index, for the pickers that need the email too. */
export const listDirectory = cache(
  async (session: Session, organisationId: string): Promise<DirectoryUserView[]> => {
    try {
      const { users } = await api.listOrganisationUsers(session, organisationId);
      return users;
    } catch {
      return [];
    }
  },
);

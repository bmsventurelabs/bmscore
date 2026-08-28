import 'server-only';
import { cache } from 'react';
import { api, type NotificationView } from './api';
import type { Session } from './session';

/**
 * The bell's contents, deduped per request.
 *
 * `cache()` for the same reason `resolveOrganisation` uses it: both app shells render
 * the bell, and Next.js has no equivalent of SvelteKit's `parent()` for handing loaded
 * data down a layout.
 *
 * Never throws. The bell is chrome — failing a whole page because a badge could not be
 * counted would trade a cosmetic degradation for a total one, which is the same rule
 * `resolveProfile` follows.
 */
export const resolveNotifications = cache(
  async (
    session: Session,
    organisationId: string,
  ): Promise<{ notifications: NotificationView[]; unread: number }> => {
    try {
      return await api.listNotifications(session, organisationId, { limit: 20 });
    } catch {
      return { notifications: [], unread: 0 };
    }
  },
);

'use server';

import { revalidatePath } from 'next/cache';
import { api } from './api';
import { readSession } from './session';
// Imported, not defined here: a `'use server'` file may export only async functions, so
// a `const` in this module is a build error `tsc` passes and `next build` rejects.
import { CURRENT_TERMS_VERSION } from '../terms';

export async function acceptTermsAction(): Promise<void> {
  const session = await readSession();
  if (!session) return;

  await api
    .recordCompliance(session, { terms_version: CURRENT_TERMS_VERSION })
    .catch(() => undefined);
  revalidatePath('/', 'layout');
}

/**
 * Records a cookie decision — including a decline, which is the point.
 *
 * A banner that only writes something when somebody accepts cannot tell "declined" from
 * "not asked yet", so it re-asks the person who already said no. That is both annoying
 * and the behaviour regulators actually object to.
 */
export async function decideCookiesAction(formData: FormData): Promise<void> {
  const session = await readSession();
  if (!session) return;

  await api
    .recordCompliance(session, { analytics_cookies: formData.get('accept') === 'true' })
    .catch(() => undefined);
  revalidatePath('/', 'layout');
}

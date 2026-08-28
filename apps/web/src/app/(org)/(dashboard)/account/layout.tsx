import { Stack } from '@chakra-ui/react';
import { PageHeader } from '@/components/page-header';
import { SettingsTabs, type SettingsTab } from '@/components/settings-tabs';
import { resolveOrganisation } from '@/lib/server/organisation';
import { resolveProfile } from '@/lib/server/profile';
import { personLabel } from '@/lib/people';

/**
 * Your account — the person, not the organisation.
 *
 * This route used to be organisation billing, which is why the plan and usage cards are
 * now under `/settings/plan`. One word could not name both, and the person had the
 * weaker claim on it right up until there was anything personal to put here.
 *
 * Nothing on this surface is organisation-scoped. It renders inside the organisation
 * shell because that is where the sidebar and the account menu live, not because any of
 * it belongs to the organisation currently selected — a password is a password in all
 * of them.
 */
const TABS: SettingsTab[] = [
  { label: 'Profile', href: '/account' },
  { label: 'Security', href: '/account/security' },
  { label: 'Appearance', href: '/account/appearance' },
  { label: 'Preferences', href: '/account/preferences' },
  { label: 'Organisations', href: '/account/organisations' },
];

export default async function AccountLayout({ children }: { children: React.ReactNode }) {
  const { session } = await resolveOrganisation('/account');
  const profile = await resolveProfile(session);

  return (
    <Stack gap={6}>
      <PageHeader title="Your account" description={personLabel(profile)} />
      <SettingsTabs tabs={TABS} root="/account" />
      {children}
    </Stack>
  );
}

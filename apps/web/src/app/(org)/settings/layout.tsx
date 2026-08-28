import { Stack } from '@chakra-ui/react';
import { PageHeader } from '@/components/page-header';
import { SettingsTabs, type SettingsTab } from '@/components/settings-tabs';
import { resolveOrganisation } from '@/lib/server/organisation';

/**
 * Organisation settings.
 *
 * The counterpart of `/account`, which is the same shape for the *person*. The split
 * is the whole reason `/account` stopped meaning organisation billing: one word cannot
 * name both, and the Plan tab below is what used to live there.
 *
 * Every tab is a route rather than a panel — see `SettingsTabs` for why. The header is
 * here so it does not repeat six times, and it names the organisation, because the
 * single most costly mistake on this surface is editing the wrong one.
 *
 * **No permission check here.** Admin-only *controls* are decided per tab from the role
 * the API returned, and every mutation is re-verified server-side (§1.3). Hiding the
 * whole section from members would also hide the Plan tab and the Danger zone, which
 * are the two things an ordinary member has a legitimate reason to open.
 */
const TABS: SettingsTab[] = [
  { label: 'General', href: '/settings' },
  { label: 'Members', href: '/settings/members' },
  { label: 'Workspaces', href: '/settings/workspaces' },
  { label: 'Sharing', href: '/settings/sharing' },
  { label: 'Plan and usage', href: '/settings/plan' },
  { label: 'API keys', href: '/settings/api-keys' },
  { label: 'Security log', href: '/settings/security-log' },
  { label: 'Danger zone', href: '/settings/danger' },
];

export default async function SettingsLayout({ children }: { children: React.ReactNode }) {
  const { selected } = await resolveOrganisation('/settings');

  return (
    <Stack gap={6}>
      <PageHeader
        title="Organisation settings"
        description={`${selected.name} · you are ${selected.role === 'admin' ? 'an' : 'a'} ${selected.role}`}
      />
      <SettingsTabs tabs={TABS} root="/settings" />
      {children}
    </Stack>
  );
}

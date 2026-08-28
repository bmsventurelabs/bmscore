import { Box, Container, Heading } from '@chakra-ui/react';
import { AppMain, AppSidebar } from '@/components/app-sidebar';
import { CommandPalette, type CommandTarget } from '@/components/command-palette';
import { ResponsiveShell } from '@/components/responsive-shell';
import { ConsentBanner } from '@/components/consent-banner';
import { SkipLink } from '@/components/skip-link';
import { DisplayPreferencesProvider } from '@/components/display-preferences';
import { ThemeSync } from '@/components/theme-sync';
import type { NavItem } from '@/components/nav-link';
import { resolveOrganisation } from '@/lib/server/organisation';
import { resolveProfile } from '@/lib/server/profile';
import { resolveNotifications } from '@/lib/server/notifications';
import { personLabel } from '@/lib/people';

/**
 * The organisation dashboard shell.
 *
 * The outer of the app's two levels. Everything here is organisation-scoped: the
 * workspace a page might touch is chosen inside the page (Templates picks an install
 * target; Activity and Approvals fan out across all of them), never carried by this
 * layout. Entering a workspace leaves this shell entirely for `(workspace)`.
 *
 * `resolveOrganisation` is called here *and* in the pages below. That is not a double
 * fetch: it is `cache()`-deduped per request, which is how this app compensates for
 * Next.js having no equivalent of SvelteKit's `parent()`.
 */

const NAV: { title?: string; items: NavItem[] }[] = [
  {
    items: [
      { label: 'Home', href: '/home', icon: 'home' },
      { label: 'All Workspaces', href: '/workspaces', icon: 'workspaces', prefix: true },
    ],
  },
  {
    title: 'Operations',
    items: [
      { label: 'Activity', href: '/activity', icon: 'activity', prefix: true },
      { label: 'Approvals', href: '/approvals', icon: 'approvals' },
    ],
  },
  {
    title: 'Set up',
    items: [
      { label: 'Templates', href: '/templates', icon: 'templates' },
      { label: 'Integrations', href: '/integrations', icon: 'integrations' },
      // Organisation settings. The *person's* settings are `/account`, reached from
      // the profile menu at the bottom of the rail — the two used to be one word and
      // one page, which is what this split fixed.
      { label: 'Settings', href: '/settings', icon: 'settings', prefix: true },
    ],
  },
];

export default async function OrganisationLayout({ children }: { children: React.ReactNode }) {
  const { session, organisations, selected } = await resolveOrganisation('/home');
  const profile = await resolveProfile(session);
  const notifications = await resolveNotifications(session, selected.organisation_id);

  // Everywhere the palette can take you. Built here rather than inside the palette so
  // it stays a dumb matcher over data the layout already had — and so the destinations
  // are the same list the sidebar renders, not a second copy that can drift.
  const targets: CommandTarget[] = [
    ...NAV.flatMap((group) =>
      group.items.map((item): CommandTarget => ({
        id: `nav:${item.href}`,
        label: item.label,
        group: 'Go to',
        href: item.href,
      })),
    ),
    ...organisations
      .filter((organisation) => organisation.organisation_id !== selected.organisation_id)
      .map((organisation): CommandTarget => ({
        id: `org:${organisation.organisation_id}`,
        label: organisation.name,
        group: 'Organisation',
        // `?org=` rather than the switch action: a palette entry is a navigation, and
        // switching writes a cookie, which only a Server Action may do.
        href: `/home?org=${organisation.organisation_id}`,
        keywords: 'switch organisation',
      })),
  ];

  return (
    <>
      <SkipLink />
      {/* Applies the theme stored on the account to this browser. Renders nothing. */}
      <ThemeSync theme={profile.preferences.theme} />
      <CommandPalette targets={targets} />
      <ResponsiveShell
        title={selected.name}
        routeDefaultCollapsed={false}
        sidebar={
          <AppSidebar
            header={
              <Box px={1}>
                <Heading size="md" letterSpacing="tight">
                  bmscore
                </Heading>
              </Box>
            }
            groups={NAV}
            organisations={organisations}
            selected={selected}
            person={{ name: personLabel(profile), email: profile.email }}
            notifications={notifications}
          />
        }
      >
        <AppMain>
          <DisplayPreferencesProvider
            locale={profile.preferences.locale}
            timezone={profile.preferences.timezone}
            dateFormat={profile.preferences.date_format}
          >
            <Container maxW="6xl" py={{ base: 6, md: 8 }} px={{ base: 4, md: 8 }}>
              {children}
            </Container>
          </DisplayPreferencesProvider>
        </AppMain>
      </ResponsiveShell>

      {/*
        Only when the decision is absent. `false` means asked and declined, and a banner
        that cannot tell those apart re-asks the person who already said no.
      */}
      {profile.compliance.analytics_cookies === undefined ? <ConsentBanner /> : null}
    </>
  );
}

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
 * The application shell — **the only one**, and the outer of the app's two levels.
 *
 * ## What changed, and why it was the whole problem
 *
 * `w/[workspaceKey]` used to live in a sibling route group, so entering a workspace
 * *replaced* this shell with a second one whose rail carried Data / Automations / AI.
 * The product's actual hierarchy is `organisation → workspace → tool`, and that
 * arrangement made the middle term invisible: you had not gone deeper, you had gone
 * somewhere else, and the only way back was an arrow in a tooltip.
 *
 * The workspace subtree is a child of this layout now. **No URL changed** — `(org)` is a
 * route group and route groups do not appear in paths — but the rail, the command
 * palette, the theme sync and the display preferences are mounted once, above both
 * levels, instead of being duplicated by a second shell that had to be kept in step.
 *
 * The nav below is organisation-scoped and stays that way. Data, Automations and AI
 * belong to a workspace and are rendered by `WorkspaceNav` under the workspace header;
 * putting them here would flatten the hierarchy again from the other direction.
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
  /*
    `/home` is the post-login destination for anything under this layout, including the
    workspace subtree. A session that expires while somebody is looking at a table
    therefore returns them to Home rather than to that table. Threading the real path
    through would mean reading it from `headers()`, which layouts are not given cleanly;
    a known, small loss, recorded rather than left to be discovered.
  */
  const { session, organisations, selected } = await resolveOrganisation('/home');
  const profile = await resolveProfile(session);
  const notifications = await resolveNotifications(session, selected.organisation_id);

  // Everywhere the palette can take you at *this* level. The workspace's own
  // destinations are derived from the path inside the palette — see
  // `lib/command-targets.ts` for why they are not passed down from here.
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
        sidebar={
          <AppSidebar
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
            {children}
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

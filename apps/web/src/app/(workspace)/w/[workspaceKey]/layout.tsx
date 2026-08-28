import NextLink from 'next/link';
import { notFound } from 'next/navigation';
import { Icon, Link as ChakraLink } from '@chakra-ui/react';
import { LuArrowLeft } from 'react-icons/lu';
import { AppMain, AppSidebar } from '@/components/app-sidebar';
import { CommandPalette, type CommandTarget } from '@/components/command-palette';
import { ResponsiveShell } from '@/components/responsive-shell';
import { SkipLink } from '@/components/skip-link';
import { DisplayPreferencesProvider } from '@/components/display-preferences';
import { ThemeSync } from '@/components/theme-sync';
import { Tooltip } from '@/components/ui/tooltip';
import type { NavItem } from '@/components/nav-link';
import { ApiRequestError, api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';
import { resolveProfile } from '@/lib/server/profile';
import { resolveNotifications } from '@/lib/server/notifications';
import { personLabel } from '@/lib/people';

/**
 * The workspace shell — the inner of the app's two levels.
 *
 * The workspace key is in the URL rather than only in a cookie because entering and
 * leaving a workspace are real navigations here: a card on All Workspaces has to be a
 * link, "← Back" has to be a link, and the browser's own back button has to work. A
 * cookie-only workspace makes all three impossible.
 *
 * That does not make the URL authorisation. The key is resolved against the list the
 * API returns, and `getWorkspace` re-checks membership server-side on every request —
 * a key for a workspace this user is not in 404s here rather than rendering anything.
 * A browser-supplied identifier is a request, never proof.
 */

function navFor(workspaceKey: string): { title?: string; items: NavItem[] }[] {
  const base = `/w/${encodeURIComponent(workspaceKey)}`;
  return [
    {
      items: [
        { label: 'Data', href: `${base}/data`, icon: 'data', prefix: true },
        { label: 'Automations', href: `${base}/automations`, icon: 'automations', prefix: true },
        { label: 'AI', href: `${base}/ai`, icon: 'ai', prefix: true },
      ],
    },
    {
      // Its own group, at the bottom of the rail. Trash is not a section you work in —
      // it is where you go after a mistake — and grouping it with Data would suggest
      // it is somewhere records normally live.
      items: [{ label: 'Trash', href: `${base}/trash`, icon: 'trash' }],
    },
  ];
}

export default async function WorkspaceLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ workspaceKey: string }>;
}) {
  const { workspaceKey } = await params;
  const { session, organisations, selected } = await resolveOrganisation(
    `/w/${encodeURIComponent(workspaceKey)}/data`,
  );
  const profile = await resolveProfile(session);
  const notifications = await resolveNotifications(session, selected.organisation_id);

  let workspaceName: string;
  try {
    const detail = await api.getWorkspace(session, selected.organisation_id, workspaceKey);
    workspaceName = detail.workspace.name;
  } catch (error) {
    // 404 and 403 are the same answer on purpose: the API refuses to say whether an
    // unreachable workspace does not exist or merely belongs to somebody else, so
    // neither does this.
    if (error instanceof ApiRequestError && (error.status === 404 || error.status === 403)) {
      notFound();
    }
    throw error;
  }

  const targets: CommandTarget[] = [
    ...navFor(workspaceKey).flatMap((group) =>
      group.items.map((item): CommandTarget => ({
        id: `nav:${item.href}`,
        label: `${workspaceName} · ${item.label}`,
        group: 'Go to',
        href: item.href,
      })),
    ),
    { id: 'nav:workspaces', label: 'All workspaces', group: 'Go to', href: '/workspaces' },
    { id: 'nav:home', label: 'Home', group: 'Go to', href: '/home' },
    { id: 'nav:settings', label: 'Organisation settings', group: 'Go to', href: '/settings' },
    { id: 'nav:account', label: 'Your account', group: 'Go to', href: '/account' },
  ];

  return (
    <>
      <SkipLink />
      {/* Applies the theme stored on the account to this browser. Renders nothing. */}
      <ThemeSync theme={profile.preferences.theme} />
      <CommandPalette targets={targets} />
      <ResponsiveShell
        title={workspaceName}
        // Collapsed by default *inside a workspace* — Data wants the width for its
        // table. That is now the starting point rather than the only option.
        routeDefaultCollapsed
        sidebar={
          <AppSidebar
            header={
              /*
            The way out, and the only thing the rail needs to say — the workspace name
            lives in the tooltip because a 3rem rail has no room for it, and dropping
            the back arrow would strand people inside a workspace.
          */
              <Tooltip
                content={`Back to workspaces · ${workspaceName}`}
                positioning={{ placement: 'right' }}
                openDelay={200}
                closeDelay={0}
              >
                <ChakraLink
                  asChild
                  display="flex"
                  alignItems="center"
                  justifyContent="center"
                  width="2.25rem"
                  height="2.25rem"
                  borderRadius="l2"
                  color="fg.muted"
                  _hover={{ color: 'fg', bg: 'bg.subtle', textDecoration: 'none' }}
                  aria-label={`Back to workspaces, leaving ${workspaceName}`}
                >
                  <NextLink href="/workspaces">
                    <Icon asChild boxSize={4}>
                      <LuArrowLeft />
                    </Icon>
                  </NextLink>
                </ChakraLink>
              </Tooltip>
            }
            groups={navFor(workspaceKey)}
            organisations={organisations}
            selected={selected}
            person={{ name: personLabel(profile), email: profile.email }}
            notifications={notifications}
            collapsed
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
    </>
  );
}

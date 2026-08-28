'use client';

import { Box, Flex, Stack } from '@chakra-ui/react';
import { logoutAction } from '@/lib/server/logout';
import { Brand } from './brand';
import { switchOrganisationAction } from '@/lib/server/organisation-switch';
import type { OrganisationSummary } from '@/lib/server/api';
import { HelpMenu } from './help-menu';
import { NavLink, type NavItem } from './nav-link';
import { useSidebarCollapsed } from './sidebar-collapse';
import { NotificationBell } from './notification-bell';
import { ProfileMenu } from './profile-menu';
import type { NotificationView } from '@/lib/server/api';
import { markAllNotificationsReadAction } from '@/lib/server/notification-actions';

interface AppSidebarProps {
  /** Nav groups, in order. A group with no title renders as a plain run of links. */
  groups: { title?: string; items: NavItem[] }[];
  organisations: OrganisationSummary[];
  selected: OrganisationSummary;
  /** The signed-in person, as the profile menu should name them. */
  person: { name: string; email: string | null };
  /**
   * The bell's contents for the organisation being looked at.
   *
   * Passed in rather than fetched here so the shell stays a Server Component and the
   * fetch is deduped with whatever else the layout already needed.
   */
  notifications: { notifications: NotificationView[]; unread: number };
  /**
   * The starting point: labels, unless something says otherwise.
   *
   * A *default*, not the answer — `ResponsiveShell` overrides it through context once
   * the person has expressed a preference, and the mobile drawer forces it false. It is
   * still a prop because the sidebar has to render sensibly on the server, before any
   * provider exists.
   */
  collapsed?: boolean;
}

const SIDEBAR_WIDTH = '15rem';
const RAIL_WIDTH = '3.25rem';

/**
 * The persistent left rail, shared by both levels of the app.
 *
 * One component, and now one instance: the organisation shell mounts it above both
 * levels, so a workspace no longer swaps in a rail of its own. `header` and `groups`
 * stayed props because the shape is still worth keeping general, but the second caller
 * that justified them is gone.
 *
 * A Server Component: it reads nothing from the browser and closes over the Server
 * Actions the profile menu posts to, so the only client JavaScript in the shell is
 * the active-link check and the dropdown itself.
 */
export function AppSidebar({
  groups,
  organisations,
  selected,
  person,
  notifications,
  collapsed: routeDefault = false,
}: AppSidebarProps) {
  // A Client Component now, and deliberately: the collapse state lives in the shell, and
  // a Server Component cannot read a client context. Everything it renders — the nav
  // links, the bell, the profile and help menus — was already client-side, so nothing
  // crossed the boundary that was not already across it. The Server Actions it closes
  // over are imported, which a Client Component may do.
  const collapsed = useSidebarCollapsed(routeDefault);

  return (
    <Flex
      as="nav"
      aria-label="Main"
      direction="column"
      width={collapsed ? RAIL_WIDTH : SIDEBAR_WIDTH}
      flexShrink={0}
      /* A full-height child of a viewport-height shell, so `height: 100%` is the whole
         answer — `position: sticky` was compensating for a shell that scrolled. */
      height="full"
      borderRightWidth="1px"
      borderColor="border"
      bg="bg.panel"
    >
      <Box
        px={collapsed ? 2 : 3}
        py={collapsed ? 2.5 : 4}
        borderBottomWidth="1px"
        borderColor="border"
      >
        <Brand collapsed={collapsed} />
      </Box>

      <Stack
        gap={collapsed ? 1 : 5}
        px={collapsed ? 2 : 3}
        py={collapsed ? 3 : 4}
        align={collapsed ? 'center' : 'stretch'}
        flex="1"
        overflowY="auto"
      >
        {groups.map((group, index) => (
          <Stack key={group.title ?? `group-${index}`} gap={0.5}>
            {group.title && !collapsed ? (
              <Box
                px={3}
                pb={1.5}
                fontSize="2xs"
                fontWeight="bold"
                letterSpacing="wider"
                textTransform="uppercase"
                color="fg.muted"
              >
                {group.title}
              </Box>
            ) : null}
            {group.items.map((item) => (
              <NavLink key={item.href} {...item} collapsed={collapsed} />
            ))}
          </Stack>
        ))}
      </Stack>

      <Box px={2} pt={2} pb={0}>
        <HelpMenu collapsed={collapsed} />
      </Box>

      <Box px={2} pt={0} pb={0}>
        <NotificationBell
          notifications={notifications.notifications}
          unread={notifications.unread}
          onMarkAllRead={markAllNotificationsReadAction}
          collapsed={collapsed}
        />
      </Box>

      <Box px={2} py={2} borderTopWidth="1px" borderColor="border">
        <ProfileMenu
          collapsed={collapsed}
          name={person.name}
          email={person.email}
          organisationName={selected.name}
          role={selected.role}
          organisations={organisations.map((organisation) => ({
            organisation_id: organisation.organisation_id,
            name: organisation.name,
          }))}
          currentOrganisationId={selected.organisation_id}
          onSignOut={logoutAction}
          onSwitchOrganisation={switchOrganisationAction}
        />
      </Box>
    </Flex>
  );
}

/**
 * The area beside the rail. The one shell wraps its children in it.
 *
 * A fixed-size flex column, not a scrolling one: what goes inside is either a workspace
 * tool, which fills it exactly and scrolls internally, or the dashboard layout, which
 * adds its own `overflowY: auto`. Making *this* the scroller would take that choice away
 * from both.
 */
export function AppMain({ children }: { children: React.ReactNode }) {
  return (
    <Box
      as="main"
      id="main"
      flex="1"
      minW={0}
      minH={0}
      display="flex"
      flexDirection="column"
      overflow="hidden"
      bg="bg"
    >
      {children}
    </Box>
  );
}

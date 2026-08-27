import { Box, Flex, Stack } from '@chakra-ui/react';
import { logoutAction } from '@/lib/server/logout';
import { switchOrganisationAction } from '@/lib/server/organisation-switch';
import type { OrganisationSummary } from '@/lib/server/api';
import { NavLink, type NavItem } from './nav-link';
import { ProfileMenu } from './profile-menu';

interface AppSidebarProps {
  /** Rendered above the nav — the brand at organisation level, "← Back" in a workspace. */
  header: React.ReactNode;
  /** Nav groups, in order. A group with no title renders as a plain run of links. */
  groups: { title?: string; items: NavItem[] }[];
  organisations: OrganisationSummary[];
  selected: OrganisationSummary;
  /** The signed-in person, as the profile menu should name them. */
  person: { name: string; email: string | null };
  /**
   * Icons only, with labels in tooltips.
   *
   * Used inside a workspace, where the sections are few and well known but the space is
   * needed: Data wants the full width for its table, and Automations puts three columns
   * side by side. The organisation dashboard keeps its labels — it is a place you read,
   * not one you work in.
   */
  collapsed?: boolean;
}

const SIDEBAR_WIDTH = '15rem';
const RAIL_WIDTH = '3.25rem';

/**
 * The persistent left rail, shared by both levels of the app.
 *
 * One component rather than two because the difference between the organisation
 * dashboard and a workspace is entirely in `header` and `groups` — the rail, the
 * profile menu at the bottom and the scroll behaviour are the same shell, and two
 * copies would drift.
 *
 * A Server Component: it reads nothing from the browser and closes over the Server
 * Actions the profile menu posts to, so the only client JavaScript in the shell is
 * the active-link check and the dropdown itself.
 */
export function AppSidebar({
  header,
  groups,
  organisations,
  selected,
  person,
  collapsed = false,
}: AppSidebarProps) {
  return (
    <Flex
      as="nav"
      aria-label="Main"
      direction="column"
      width={collapsed ? RAIL_WIDTH : SIDEBAR_WIDTH}
      flexShrink={0}
      height="100dvh"
      position="sticky"
      top={0}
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
        {header}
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

/** The scrolling area beside the sidebar. Both shells wrap their children in it. */
export function AppMain({ children }: { children: React.ReactNode }) {
  return (
    <Box as="main" id="main" flex="1" minW={0} minH="100dvh" bg="bg">
      {children}
    </Box>
  );
}

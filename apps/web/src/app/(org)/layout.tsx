import { Box, Container, Flex, Heading } from '@chakra-ui/react';
import { AppMain, AppSidebar } from '@/components/app-sidebar';
import type { NavItem } from '@/components/nav-link';
import { resolveOrganisation } from '@/lib/server/organisation';
import { resolveProfile } from '@/lib/server/profile';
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
      { label: 'Account', href: '/account', icon: 'organisation' },
    ],
  },
];

export default async function OrganisationLayout({ children }: { children: React.ReactNode }) {
  const { session, organisations, selected } = await resolveOrganisation('/home');
  const profile = await resolveProfile(session);

  return (
    <Flex minH="100dvh" align="stretch">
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
      />
      <AppMain>
        <Container maxW="6xl" py={{ base: 6, md: 8 }} px={{ base: 4, md: 8 }}>
          {children}
        </Container>
      </AppMain>
    </Flex>
  );
}

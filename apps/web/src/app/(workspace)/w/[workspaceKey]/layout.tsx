import NextLink from 'next/link';
import { notFound } from 'next/navigation';
import { Box, Flex, Icon, Link as ChakraLink, Stack, Text } from '@chakra-ui/react';
import { LuArrowLeft } from 'react-icons/lu';
import { AppMain, AppSidebar } from '@/components/app-sidebar';
import type { NavItem } from '@/components/nav-link';
import { ApiRequestError, api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';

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

  return (
    <Flex minH="100dvh" align="stretch">
      <AppSidebar
        header={
          <Stack gap={2}>
            <ChakraLink
              asChild
              display="flex"
              alignItems="center"
              gap={1.5}
              px={1}
              fontSize="xs"
              color="fg.muted"
              _hover={{ color: 'fg', textDecoration: 'none' }}
            >
              <NextLink href="/workspaces">
                <Icon asChild boxSize={3.5}>
                <LuArrowLeft />
              </Icon>
                Back
              </NextLink>
            </ChakraLink>
            <Box px={1}>
              <Text fontWeight="semibold" truncate>
                {workspaceName}
              </Text>
              <Text fontSize="2xs" color="fg.muted" fontFamily="mono" truncate>
                {workspaceKey}
              </Text>
            </Box>
          </Stack>
        }
        groups={navFor(workspaceKey)}
        organisations={organisations}
        selected={selected}
        email={session.email ?? 'Signed in'}
      />
      <AppMain>{children}</AppMain>
    </Flex>
  );
}

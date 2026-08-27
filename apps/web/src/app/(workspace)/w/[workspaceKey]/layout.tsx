import NextLink from 'next/link';
import { notFound } from 'next/navigation';
import { Flex, Icon, Link as ChakraLink } from '@chakra-ui/react';
import { LuArrowLeft } from 'react-icons/lu';
import { AppMain, AppSidebar } from '@/components/app-sidebar';
import { Tooltip } from '@/components/ui/tooltip';
import type { NavItem } from '@/components/nav-link';
import { ApiRequestError, api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';
import { resolveProfile } from '@/lib/server/profile';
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
        collapsed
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
      />
      <AppMain>{children}</AppMain>
    </Flex>
  );
}

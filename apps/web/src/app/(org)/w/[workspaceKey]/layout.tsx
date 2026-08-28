import { notFound } from 'next/navigation';
import { Flex } from '@chakra-ui/react';
import { WorkspaceHeader } from '@/components/workspace/workspace-header';
import { WorkspaceNav } from '@/components/workspace/workspace-nav';
import { ApiRequestError, api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';

/**
 * The workspace shell — the inner of the app's two levels.
 *
 * Renders *inside* the organisation shell rather than instead of it, so the rail stays
 * put and this layout adds only what a workspace itself needs: which workspace you are
 * in, what can be done to the whole of it, and which of its three tools is open.
 *
 * The workspace key is in the URL rather than only in a cookie because entering and
 * leaving a workspace are real navigations: a card on All Workspaces has to be a link,
 * the breadcrumb has to be a link, and the browser's own back button has to work. A
 * cookie-only workspace makes all three impossible.
 *
 * That does not make the URL authorisation. The key is resolved against what the API
 * returns, and `getWorkspace` re-checks membership server-side on every request — a key
 * for a workspace this user is not in 404s here rather than rendering anything.
 * A browser-supplied identifier is a request, never proof.
 *
 * ## The full-height contract lives here
 *
 * This layout is a fixed-height flex column and `children` gets `flex="1" minH={0}`, so
 * a tool receives an exactly-sized box and nothing below it has to measure the viewport.
 * The five tool pages used to carry `height="100dvh"` each — five copies of one
 * measurement, none of which knew about the mobile bar above them.
 *
 * `minH={0}` is the half that is easy to omit and impossible to spot afterwards: without
 * it a flex child refuses to shrink below its content, so a long table pushes its own
 * pagination off the bottom of the screen instead of scrolling inside itself.
 */
export default async function WorkspaceLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ workspaceKey: string }>;
}) {
  const { workspaceKey } = await params;
  const { session, selected } = await resolveOrganisation(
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
    <Flex direction="column" flex="1" minW={0} minH={0} overflow="hidden" bg="bg">
      <WorkspaceHeader
        organisationName={selected.name}
        workspaceName={workspaceName}
        workspaceKey={workspaceKey}
        canManage={selected.role === 'owner' || selected.role === 'admin'}
      />
      <WorkspaceNav workspaceKey={workspaceKey} />
      <Flex direction="column" flex="1" minW={0} minH={0}>
        {children}
      </Flex>
    </Flex>
  );
}

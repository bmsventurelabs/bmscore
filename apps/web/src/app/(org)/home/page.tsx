import type { Metadata } from 'next';
import NextLink from 'next/link';
import {
  Alert,
  Badge,
  Button,
  Card,
  Flex,
  Icon,
  LinkBox,
  LinkOverlay,
  SimpleGrid,
  Spinner,
  Stack,
  Text,
} from '@chakra-ui/react';
import { LuArrowRight, LuCheck, LuLayoutGrid, LuShapes, LuUsers } from 'react-icons/lu';
import { PageHeader } from '@/components/page-header';
import { EmptyState } from '@/components/empty-state';
import { ApiRequestError, api, type WorkspaceSummary } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';
import { resolveProfile } from '@/lib/server/profile';
import { ProvisioningPoller } from './provisioning-poller';
import { SetupChecklist, type SetupStep } from './setup-checklist';

export const metadata: Metadata = { title: 'Home · bmscore' };

/**
 * The dashboard, and the product's first run.
 *
 * Before this stage the whole path was: register, verify, name an organisation, watch a
 * spinner for three to five minutes, arrive at an empty page with two links. Three of
 * those steps are still necessary; the spinner and the empty page were not.
 *
 * What this page now decides, in order:
 *
 *   **Provisioning** — the wait is filled with the one thing that genuinely works while
 *   Aurora comes up: inviting people. Invitations are control-plane rows, and Stage 3's
 *   routes resolve against observable rather than active statuses precisely so this is
 *   possible. Everything else on the checklist is shown greyed, so the wait reads as
 *   progress rather than as nothing happening.
 *
 *   **Joined, not founded** — somebody who accepted an invitation and belongs to no
 *   workspace yet gets their own first run, not the founder's. Telling them to install
 *   a template they have no permission to install would be worse than telling them
 *   nothing.
 *
 *   **Set up, incomplete** — the checklist, which disappears when it is done.
 *
 *   **Finished** — the ordinary dashboard, which is what this page used to be.
 */
export default async function HomePage() {
  const { session, selected } = await resolveOrganisation('/home');
  const organisationId = selected.organisation_id;
  const canAdminister = selected.role === 'owner' || selected.role === 'admin';

  const profile = await resolveProfile(session);
  const named = Boolean(profile.display_name);

  // Whether anybody else has been invited. Needs admin, so a member is not asked —
  // that would be a guaranteed 403 in the log — and the step counts as done for them
  // rather than showing as a task they cannot do.
  const teamStarted = canAdminister ? await hasTeam(session, organisationId) : true;

  if (selected.tenant_status === 'provisioning') {
    return (
      <Stack gap={6}>
        <ProvisioningPoller />
        <PageHeader
          title={selected.name}
          description="Setting up. This page updates itself — nothing to refresh."
        />

        <Card.Root>
          <Card.Header>
            <Card.Title display="flex" alignItems="center" gap={2} fontSize="md">
              <Spinner size="sm" />
              Building your database
            </Card.Title>
            <Card.Description>
              This organisation gets a database, a login role and file storage of its own, shared
              with nothing else. That takes a few minutes.
            </Card.Description>
          </Card.Header>
        </Card.Root>

        <SetupChecklist
          heading="While you wait"
          description="Inviting people works right now — the rest unlocks when the database is ready."
          canInvite={canAdminister}
          steps={setupSteps({ named, teamStarted, hasTables: false, provisioning: true })}
        />
      </Stack>
    );
  }

  if (selected.tenant_status === 'failed') {
    return (
      <Stack gap={6}>
        <PageHeader title={selected.name} />
        <Alert.Root status="error">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>Setup did not complete</Alert.Title>
            <Alert.Description>
              Provisioning for this organisation failed. Please contact support.
            </Alert.Description>
          </Alert.Content>
        </Alert.Root>
      </Stack>
    );
  }

  const { workspaces } = await api.listWorkspaces(session, organisationId);

  // Somebody who joined an organisation they are not an admin of, and has not been put
  // in a workspace yet. Their first run is a different page: there is nothing for them
  // to set up, and the thing they need is for a colleague to add them.
  if (workspaces.length === 0 && !canAdminister) {
    return (
      <Stack gap={6}>
        <PageHeader title={selected.name} description="You have joined this organisation." />
        <EmptyState
          icon={<LuUsers />}
          title="Waiting to be added to a workspace"
          description="Work lives in workspaces — departments inside this organisation. An owner or administrator can add you to one, and everything will appear here."
        />
      </Stack>
    );
  }

  const hasTables = await hasAnyTable(session, organisationId, workspaces);
  const steps = setupSteps({ named, teamStarted, hasTables, provisioning: false });
  const outstanding = steps.some((step) => !step.done);

  return (
    <Stack gap={6}>
      <PageHeader title={selected.name} description={`Signed in as ${selected.role}`} />

      {outstanding ? (
        <SetupChecklist
          canInvite={canAdminister}
          steps={steps}
          description="A few things left. This card goes away once they are done."
        />
      ) : null}

      <SimpleGrid columns={{ base: 1, md: 2 }} gap={4}>
        <Card.Root>
          <Card.Header>
            <Card.Title>Workspaces</Card.Title>
            <Card.Description>
              {workspaces.length === 1
                ? 'One workspace holds your tables, automations and agents.'
                : `${String(workspaces.length)} workspaces hold your tables, automations and agents.`}
            </Card.Description>
          </Card.Header>
          <Card.Footer>
            <Button asChild variant="outline" size="sm">
              <NextLink href="/workspaces">
                <LuLayoutGrid /> All workspaces <LuArrowRight />
              </NextLink>
            </Button>
          </Card.Footer>
        </Card.Root>

        <Card.Root>
          <Card.Header>
            <Card.Title>Start from a template</Card.Title>
            <Card.Description>
              A template installs a set of tables, an agent and a workflow into a workspace, all
              editable afterwards.
            </Card.Description>
          </Card.Header>
          <Card.Footer>
            <Button asChild variant="outline" size="sm">
              <NextLink href="/templates">
                <LuShapes /> Browse templates <LuArrowRight />
              </NextLink>
            </Button>
          </Card.Footer>
        </Card.Root>
      </SimpleGrid>

      {workspaces.length > 0 ? (
        <Stack gap={2}>
          <Text fontSize="sm" fontWeight="semibold" color="fg.muted">
            Jump back in
          </Text>
          <SimpleGrid columns={{ base: 1, sm: 2, md: 3 }} gap={3}>
            {workspaces.slice(0, 6).map((workspace) => (
              <Card.Root
                key={workspace.key}
                size="sm"
                asChild
                _hover={{ borderColor: 'border.emphasized' }}
              >
                <LinkBox>
                  <Card.Body>
                    <LinkOverlay asChild>
                      <NextLink href={`/w/${encodeURIComponent(workspace.key)}/data`}>
                        <Text fontWeight="medium" truncate>
                          {workspace.name}
                        </Text>
                      </NextLink>
                    </LinkOverlay>
                    <Text fontSize="xs" color="fg.muted" truncate>
                      {workspace.description ?? 'Open workspace'}
                    </Text>
                  </Card.Body>
                </LinkBox>
              </Card.Root>
            ))}
          </SimpleGrid>
        </Stack>
      ) : null}

      {!outstanding ? (
        <Flex align="center" gap={2} color="fg.muted">
          {/*
            An element, not a component. This is a Server Component, and a React
            component is a function — which cannot cross the server/client boundary into
            Chakra's `Icon`. `asChild` takes the rendered element instead. Same rule the
            comment on `EmptyState.icon` states.
          */}
          <Icon asChild boxSize={4}>
            <LuCheck />
          </Icon>
          <Text fontSize="xs">
            Setup complete.{' '}
            <Badge size="sm" variant="subtle">
              {selected.role}
            </Badge>
          </Text>
        </Flex>
      ) : null}
    </Stack>
  );
}

/**
 * The checklist, in the order somebody should do it.
 *
 * Naming yourself comes first because it is instant and because every other person in
 * the organisation sees the result. Inviting is second because it is the step that
 * works during provisioning. Tables are last because they are the one that needs a
 * database.
 */
function setupSteps(state: {
  named: boolean;
  teamStarted: boolean;
  hasTables: boolean;
  provisioning: boolean;
}): SetupStep[] {
  return [
    {
      id: 'name',
      title: 'Add your name',
      description: 'So colleagues see a person beside your records rather than an id.',
      done: state.named,
      href: '/account',
      action: 'Profile',
    },
    {
      id: 'team',
      title: 'Invite your team',
      description: 'They get a link that only works for the address you type.',
      done: state.teamStarted,
      kind: 'invite',
    },
    {
      id: 'tables',
      title: 'Add your first tables',
      description: state.provisioning
        ? 'Available as soon as the database is ready.'
        : 'Install a template, or build a table from scratch.',
      done: state.hasTables,
      ...(state.provisioning ? {} : { href: '/templates', action: 'Templates' }),
    },
  ];
}

/** Has anybody else been invited or joined? Admin-only, and best-effort. */
async function hasTeam(
  session: Parameters<typeof api.listMembers>[0],
  organisationId: string,
): Promise<boolean> {
  try {
    const [members, invitations] = await Promise.all([
      api.listMembers(session, organisationId),
      api.listInvitations(session, organisationId),
    ]);
    return members.members.length > 1 || invitations.invitations.length > 0;
  } catch (error) {
    if (error instanceof ApiRequestError) return true;
    throw error;
  }
}

/**
 * Does any workspace hold a table yet?
 *
 * Stops at the first one that does. A tenant with many workspaces is a tenant that is
 * long past onboarding, so the loop that looks expensive in principle exits on its
 * first iteration in every case where the answer matters.
 */
async function hasAnyTable(
  session: Parameters<typeof api.listCollections>[0],
  organisationId: string,
  workspaces: WorkspaceSummary[],
): Promise<boolean> {
  for (const workspace of workspaces) {
    try {
      const { collections } = await api.listCollections(session, organisationId, workspace.key);
      if (collections.some((collection) => !collection.is_system)) return true;
    } catch (error) {
      if (!(error instanceof ApiRequestError)) throw error;
    }
  }
  return false;
}

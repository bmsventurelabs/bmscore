import type { Metadata } from 'next';
import NextLink from 'next/link';
import {
  Badge,
  Card,
  Flex,
  Icon,
  LinkBox,
  LinkOverlay,
  SimpleGrid,
  Stack,
  Text,
} from '@chakra-ui/react';
import { LuArrowRight, LuLayoutGrid } from 'react-icons/lu';
import { EmptyState } from '@/components/empty-state';
import { PageHeader } from '@/components/page-header';
import { api } from '@/lib/server/api';
import { resolveOrganisation } from '@/lib/server/organisation';
import { CreateWorkspaceDialog } from './create-workspace-dialog';

export const metadata: Metadata = { title: 'Workspaces · bmscore' };

export default async function WorkspacesPage() {
  const { session, selected } = await resolveOrganisation('/workspaces');

  // `listWorkspaces` returns only the workspaces this user may actually enter, so
  // everything rendered here is somewhere the next request will be allowed into.
  // Organisation owners and admins see all of them; a member sees the ones they are
  // in. Nothing here filters — the API already did.
  const { workspaces } = await api.listWorkspaces(session, selected.organisation_id);
  const canCreate = selected.role === 'owner' || selected.role === 'admin';

  return (
    <Stack gap={6}>
      <PageHeader
        title="All workspaces"
        description="Each workspace holds its own tables, automations and agents."
        actions={<CreateWorkspaceDialog disabled={!canCreate} />}
      />

      {workspaces.length === 0 ? (
        <EmptyState
          icon={<LuLayoutGrid />}
          title="No workspaces yet"
          description={
            canCreate
              ? 'Create a workspace to start adding tables, automations and agents.'
              : 'You are a member of this organisation but not of any of its workspaces. An owner or admin can add you to one.'
          }
        />
      ) : (
        <SimpleGrid columns={{ base: 1, md: 2, xl: 3 }} gap={4}>
          {workspaces.map((workspace) => (
            /*
              LinkBox/LinkOverlay rather than a link wrapped around the card: the
              whole card has to be the click target ("open a workspace by clicking
              it"), and an anchor wrapping block content only covers its own text.
              The overlay stretches to the card's bounds instead.
            */
            <Card.Root
              key={workspace.key}
              asChild
              _hover={{ borderColor: 'border.emphasized', shadow: 'xs' }}
              transition="border-color 0.12s, box-shadow 0.12s"
            >
              <LinkBox>
                <Card.Body>
                  <Stack gap={2}>
                    <Flex align="center" gap={2}>
                      <LinkOverlay asChild>
                        <NextLink href={`/w/${encodeURIComponent(workspace.key)}/data`}>
                          <Text fontWeight="semibold" truncate>
                            {workspace.name}
                          </Text>
                        </NextLink>
                      </LinkOverlay>
                      {workspace.is_default ? (
                        <Badge size="sm" variant="subtle">
                          Default
                        </Badge>
                      ) : null}
                    </Flex>
                    <Text fontSize="sm" color="fg.muted" lineClamp={2} minH="2.5em">
                      {workspace.description ?? 'No description.'}
                    </Text>
                    <Flex align="center" gap={1.5} color="fg.muted" fontSize="xs">
                      <Text fontFamily="mono">{workspace.key}</Text>
                      <Icon asChild boxSize={3}>
                        <LuArrowRight />
                      </Icon>
                    </Flex>
                  </Stack>
                </Card.Body>
              </LinkBox>
            </Card.Root>
          ))}
        </SimpleGrid>
      )}
    </Stack>
  );
}

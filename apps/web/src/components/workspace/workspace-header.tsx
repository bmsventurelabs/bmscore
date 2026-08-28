'use client';

import NextLink from 'next/link';
import { Flex, Icon, IconButton, Link as ChakraLink, Text } from '@chakra-ui/react';
import { LuChevronRight, LuEllipsis, LuShare2, LuTrash2, LuUsers } from 'react-icons/lu';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from '@/components/ui/menu';

/**
 * The workspace's own title bar: where you are, and what you can do to the whole
 * workspace rather than to one thing inside it.
 *
 * The breadcrumb is the point. The organisation rail beside it says *which* organisation
 * you are in; this says which workspace within it, and makes the containment visible
 * instead of leaving it to be inferred. The organisation segment is a link back to
 * `/workspaces`, which is what replaced the back-arrow the old workspace rail carried in
 * a tooltip.
 *
 * Trash lives in the overflow menu rather than in `WorkspaceNav`. It is not a fourth
 * tool — you go there after a mistake, not to work — and putting it beside Data would
 * suggest it is somewhere records normally live.
 */
export function WorkspaceHeader({
  organisationName,
  workspaceName,
  workspaceKey,
  canManage,
}: {
  organisationName: string;
  workspaceName: string;
  workspaceKey: string;
  /** Organisation owner or admin. Sharing and workspace settings are admin-gated
      server-side, so offering them to a member would be an invitation to a 403. */
  canManage: boolean;
}) {
  const base = `/w/${encodeURIComponent(workspaceKey)}`;

  return (
    <Flex
      align="center"
      justify="space-between"
      gap={3}
      px={4}
      minH="workspaceHeader"
      flexShrink={0}
      borderBottomWidth="1px"
      borderColor="border"
      bg="bg.panel"
    >
      <Flex align="center" gap={1} minW={0}>
        <ChakraLink
          asChild
          fontSize="sm"
          color="fg.muted"
          truncate
          _hover={{ color: 'fg', textDecoration: 'none' }}
        >
          <NextLink href="/workspaces">{organisationName}</NextLink>
        </ChakraLink>
        <Icon asChild boxSize={3.5} color="fg.subtle" flexShrink={0}>
          <LuChevronRight />
        </Icon>
        <Text as="h1" fontSize="sm" fontWeight="semibold" truncate>
          {workspaceName}
        </Text>
      </Flex>

      <Flex align="center" gap={1} flexShrink={0}>
        {canManage ? (
          <ChakraLink
            asChild
            display="inline-flex"
            alignItems="center"
            gap={1.5}
            px={2}
            height="1.75rem"
            borderRadius="l2"
            fontSize="xs"
            fontWeight="medium"
            color="fg.muted"
            _hover={{ bg: 'bg.emphasized', color: 'fg', textDecoration: 'none' }}
          >
            <NextLink href="/settings/sharing">
              <Icon asChild boxSize={3.5}>
                <LuShare2 />
              </Icon>
              Share
            </NextLink>
          </ChakraLink>
        ) : null}

        <MenuRoot>
          <MenuTrigger asChild>
            <IconButton aria-label="Workspace actions" variant="ghost" size="xs">
              <LuEllipsis />
            </IconButton>
          </MenuTrigger>
          <MenuContent minW="12rem">
            <MenuItem value="trash" asChild>
              <NextLink href={`${base}/trash`}>
                <LuTrash2 /> Trash
              </NextLink>
            </MenuItem>
            {canManage ? (
              <MenuItem value="members" asChild>
                <NextLink href="/settings/workspaces">
                  <LuUsers /> Workspaces and members
                </NextLink>
              </MenuItem>
            ) : null}
          </MenuContent>
        </MenuRoot>
      </Flex>
    </Flex>
  );
}

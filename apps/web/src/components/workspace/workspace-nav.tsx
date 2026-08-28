'use client';

import NextLink from 'next/link';
import { usePathname } from 'next/navigation';
import { Flex, Icon } from '@chakra-ui/react';
import { LuBot, LuTable, LuWorkflow } from 'react-icons/lu';
import { NavigationItem } from '@/components/ui/navigation-item';

/**
 * Data · Automations · AI — the second level of the app's navigation.
 *
 * **Links, not a `Tabs.Root`**, for the reasons `settings-tabs.tsx` already sets out:
 * each tool is a route, so each is a URL somebody can bookmark and deep-link, and a
 * server-rendered page per tool means opening the agent editor does not also fetch the
 * workspace's tables. That argument is settled; this component is not the place to
 * reopen it.
 *
 * These three used to be the *sidebar* inside a workspace, which is why entering one
 * felt like leaving the organisation. They are a strip under the workspace header now,
 * and the organisation rail stays where it was.
 */
const TOOLS = [
  { label: 'Data', segment: 'data', icon: LuTable },
  { label: 'Automations', segment: 'automations', icon: LuWorkflow },
  { label: 'AI', segment: 'ai', icon: LuBot },
] as const;

export function WorkspaceNav({ workspaceKey }: { workspaceKey: string }) {
  const pathname = usePathname();
  const base = `/w/${encodeURIComponent(workspaceKey)}`;

  return (
    <Flex
      as="nav"
      aria-label="Workspace"
      align="center"
      gap={1}
      px={4}
      minH="workspaceNav"
      flexShrink={0}
      borderBottomWidth="1px"
      borderColor="border"
      bg="bg.panel"
      overflowX="auto"
      /* Once one axis is not `visible` the other computes to `auto`, so leaving this
         out gives the strip a vertical scrollbar of its own. */
      overflowY="hidden"
    >
      {TOOLS.map((tool) => {
        const href = `${base}/${tool.segment}`;
        // Prefix, not equality: `/data` must stay lit on `/data/customers`.
        const active = pathname === href || pathname.startsWith(`${href}/`);

        return (
          <NavigationItem
            key={tool.segment}
            variant="tab"
            asChild
            data-selected={active ? '' : undefined}
          >
            <NextLink href={href} aria-current={active ? 'page' : undefined}>
              <Icon as={tool.icon} boxSize={4} flexShrink={0} />
              {tool.label}
            </NextLink>
          </NavigationItem>
        );
      })}
    </Flex>
  );
}

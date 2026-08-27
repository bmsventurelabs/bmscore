'use client';

import NextLink from 'next/link';
import { usePathname } from 'next/navigation';
import { Box, Icon, Link as ChakraLink, Text } from '@chakra-ui/react';
import {
  LuActivity,
  LuBot,
  LuBuilding2,
  LuCircleCheckBig,
  LuHouse,
  LuLayoutGrid,
  LuPlug,
  LuShapes,
  LuTable,
  LuWorkflow,
} from 'react-icons/lu';

/**
 * Nav icons are looked up by name here rather than passed in as components.
 *
 * A React component is a function, and a function cannot cross the server/client
 * boundary — the layouts that declare these nav items are Server Components, so handing
 * one an `IconType` fails at render with "Functions cannot be passed directly to Client
 * Components". A string key is serialisable, so the icon is resolved on this side.
 */
const ICONS = {
  activity: LuActivity,
  ai: LuBot,
  approvals: LuCircleCheckBig,
  automations: LuWorkflow,
  data: LuTable,
  home: LuHouse,
  integrations: LuPlug,
  organisation: LuBuilding2,
  templates: LuShapes,
  workspaces: LuLayoutGrid,
} as const;

export type NavIconName = keyof typeof ICONS;

export interface NavItem {
  label: string;
  href: string;
  icon: NavIconName;
  /** Match on prefix rather than equality — `/data` should stay lit on `/data/jobs`. */
  prefix?: boolean;
}

/**
 * One sidebar row.
 *
 * A Client Component only because the active state needs `usePathname`. Everything
 * around it in the shell stays server-rendered.
 */
export function NavLink({ label, href, icon, prefix = false }: NavItem) {
  const pathname = usePathname();
  const active = prefix ? pathname === href || pathname.startsWith(`${href}/`) : pathname === href;

  return (
    <ChakraLink
      asChild
      display="flex"
      alignItems="center"
      gap={2.5}
      px={3}
      py={2}
      borderRadius="l2"
      fontSize="sm"
      fontWeight={active ? 'semibold' : 'medium'}
      color={active ? 'fg' : 'fg.muted'}
      bg={active ? 'bg.emphasized' : 'transparent'}
      _hover={{ bg: active ? 'bg.emphasized' : 'bg.subtle', color: 'fg', textDecoration: 'none' }}
      aria-current={active ? 'page' : undefined}
    >
      <NextLink href={href}>
        <Icon as={ICONS[icon]} boxSize={4} flexShrink={0} />
        <Box as="span" truncate>
          <Text as="span" fontSize="sm">
            {label}
          </Text>
        </Box>
      </NextLink>
    </ChakraLink>
  );
}

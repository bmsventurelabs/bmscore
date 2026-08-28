'use client';

import NextLink from 'next/link';
import { usePathname } from 'next/navigation';
import { Box, Icon, Text } from '@chakra-ui/react';
import { NavigationItem } from '@/components/ui/navigation-item';
import { Tooltip } from '@/components/ui/tooltip';
import {
  LuActivity,
  LuBot,
  LuBuilding2,
  LuCircleCheckBig,
  LuHouse,
  LuLayoutGrid,
  LuPlug,
  LuSettings,
  LuShapes,
  LuTable,
  LuTrash2,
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
  settings: LuSettings,
  templates: LuShapes,
  trash: LuTrash2,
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

interface NavLinkProps extends NavItem {
  /** Icon only, with the label moved into a tooltip. */
  collapsed?: boolean;
}

/**
 * One sidebar row.
 *
 * A Client Component only because the active state needs `usePathname`. Everything
 * around it in the shell stays server-rendered.
 */
export function NavLink({ label, href, icon, prefix = false, collapsed = false }: NavLinkProps) {
  const pathname = usePathname();
  const active = prefix ? pathname === href || pathname.startsWith(`${href}/`) : pathname === href;

  const link = (
    <NavigationItem
      variant="rail"
      collapsed={collapsed}
      asChild
      /*
        An attribute rather than a `variant="active"`, because selection has to compose
        with the collapsed state and with every other variant — see `theme/recipes.ts`.
      */
      data-selected={active ? '' : undefined}
      aria-current={active ? 'page' : undefined}
      aria-label={collapsed ? label : undefined}
    >
      <NextLink href={href}>
        <Icon as={ICONS[icon]} boxSize={4} flexShrink={0} />
        {collapsed ? null : (
          <Box as="span" truncate>
            <Text as="span" fontSize="sm">
              {label}
            </Text>
          </Box>
        )}
      </NextLink>
    </NavigationItem>
  );

  // The label has to go somewhere when the rail is icons only, and a tooltip is the
  // only place left. `aria-label` above carries it for anything not using a pointer.
  return collapsed ? (
    <Tooltip content={label} positioning={{ placement: 'right' }} openDelay={200} closeDelay={0}>
      {link}
    </Tooltip>
  ) : (
    link
  );
}

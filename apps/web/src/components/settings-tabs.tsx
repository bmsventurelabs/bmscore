'use client';

import NextLink from 'next/link';
import { usePathname } from 'next/navigation';
import { Box, Flex, Link as ChakraLink } from '@chakra-ui/react';

export interface SettingsTab {
  label: string;
  href: string;
}

/**
 * The tab strip above both settings surfaces.
 *
 * **Links, not a `Tabs.Root`.** Each tab is a route, so each is a URL somebody can
 * bookmark, deep-link a colleague to, and reload without losing their place — and a
 * server-rendered page per tab means the members list is not fetched to render the
 * appearance panel. Chakra's `Tabs` would put all of that in one client component and
 * one document.
 *
 * A Client Component only for `usePathname`, exactly like `NavLink`. The pages either
 * side of it stay server-rendered.
 *
 * Matching is by prefix, with the index tab as the exception: `/settings` is a prefix
 * of every other tab's href, so treating it that way would leave General lit on all of
 * them.
 */
export function SettingsTabs({ tabs, root }: { tabs: SettingsTab[]; root: string }) {
  const pathname = usePathname();

  return (
    <Box borderBottomWidth="1px" borderColor="border" overflowX="auto">
      <Flex as="nav" aria-label="Settings sections" gap={1} minW="max-content">
        {tabs.map((tab) => {
          const active =
            tab.href === root
              ? pathname === root
              : pathname === tab.href || pathname.startsWith(`${tab.href}/`);

          return (
            <ChakraLink
              key={tab.href}
              asChild
              px={3}
              py={2.5}
              fontSize="sm"
              fontWeight={active ? 'semibold' : 'medium'}
              color={active ? 'fg' : 'fg.muted'}
              borderBottomWidth="2px"
              // The inactive border is transparent rather than absent, so the row does
              // not shift by two pixels as the active tab moves.
              borderColor={active ? 'fg' : 'transparent'}
              mb="-1px"
              _hover={{ color: 'fg', textDecoration: 'none' }}
            >
              <NextLink href={tab.href} aria-current={active ? 'page' : undefined}>
                {tab.label}
              </NextLink>
            </ChakraLink>
          );
        })}
      </Flex>
    </Box>
  );
}

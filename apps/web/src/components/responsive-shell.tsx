'use client';

import { useEffect, useState } from 'react';
import { Box, Flex, IconButton, Text } from '@chakra-ui/react';
import { LuMenu, LuPanelLeftClose, LuPanelLeftOpen } from 'react-icons/lu';
import { DrawerBackdrop, DrawerContent, DrawerRoot } from '@/components/ui/drawer';
import { SidebarCollapseProvider } from './sidebar-collapse';

/**
 * Makes the shell work on a phone, and lets a person collapse the rail themselves.
 *
 * `app-sidebar.tsx` was a fixed-width sticky flex column with no breakpoint and no
 * drawer: below about 900px the content had nowhere to go. And `collapsed` was decided
 * by the *route* — expanded at organisation level, collapsed inside a workspace — so
 * somebody on a 13-inch screen could not reclaim the space, and somebody on a 32-inch
 * one could not keep their labels.
 *
 * The collapse state lives here and reaches the sidebar through a context rather than a
 * prop, because a Server Component cannot hand a Client Component a render function.
 * `sidebar-collapse.tsx` records that boundary rule and what it cost to learn.
 *
 * ## Why the collapse preference is local, unlike the theme
 *
 * Stage 5 put the theme on the account so it follows a person to their next browser.
 * This one deliberately does not, and the difference is what the preference is *about*:
 * a theme is a taste, and a collapsed rail is a response to the screen in front of you.
 * Syncing it would mean collapsing the sidebar on a laptop and finding a 32-inch monitor
 * had followed suit. `localStorage`, read after mount so the server render is stable.
 */
const COLLAPSE_KEY = 'bmscore.sidebar.collapsed';

export function ResponsiveShell({
  children,
  sidebar,
  routeDefaultCollapsed = false,
  title,
}: {
  children: React.ReactNode;
  /**
   * The rendered sidebar.
   *
   * A `ReactNode`, never a render function: **a function cannot cross from a Server
   * Component to a Client Component.** The collapse state reaches it through
   * `SidebarCollapseProvider` instead, which is why the same element can be placed in
   * the desktop rail and in the drawer and mean something different in each.
   */
  sidebar: React.ReactNode;
  /**
   * The starting point, before the person has expressed a preference, and the server
   * render.
   *
   * This used to differ by route — expanded at organisation level, collapsed inside a
   * workspace — which made sense while entering a workspace swapped one shell for
   * another. It is one persistent rail now, and a rail that collapses itself as you
   * navigate is a rail that appears to jump. So it defaults to expanded everywhere and
   * the stored preference below is the only thing that changes it.
   */
  routeDefaultCollapsed?: boolean;
  /** Shown beside the hamburger on mobile, where the sidebar's own header is hidden. */
  title: string;
}) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(routeDefaultCollapsed);

  // After mount, never during render: reading `localStorage` while rendering would make
  // the server and client disagree and throw the tree away — the same class of mistake
  // §2.19 records for date formatting.
  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(COLLAPSE_KEY);
      if (stored !== null) setCollapsed(stored === 'true');
    } catch {
      // Private mode, or storage disabled. The route default stands.
    }
  }, []);

  function toggleCollapsed() {
    setCollapsed((current) => {
      const next = !current;
      try {
        window.localStorage.setItem(COLLAPSE_KEY, String(next));
      } catch {
        // Not being able to remember it is not a reason to refuse to do it.
      }
      return next;
    });
  }

  /*
    A fixed-height shell, not a `minHeight` one.

    The workspace tools are editors that must fill exactly what is left of the viewport
    and scroll inside themselves. While the shell only had a *minimum* height, each of
    them measured `100dvh` for itself — five copies of one number, none of which
    subtracted the mobile bar above them. Pinning the shell to the viewport here means
    the height arrives as `flex: 1` and nothing downstream has to do arithmetic.

    The dashboard pages, which do scroll as documents, get their scrolling back from
    `(dashboard)/layout.tsx`.
  */
  return (
    <Flex height="100dvh" overflow="hidden" align="stretch">
      {/*
        Two renderings of one sidebar, switched by CSS rather than by JavaScript.
        A `useMediaQuery` would work and would flash the wrong one on first paint,
        because the server does not know the viewport. `display` does not.
      */}
      <Box display={{ base: 'none', md: 'block' }} flexShrink={0}>
        <SidebarCollapseProvider collapsed={collapsed}>{sidebar}</SidebarCollapseProvider>
      </Box>

      <Box flex="1" minW={0} minH={0} display="flex" flexDirection="column">
        {/* The mobile bar. Hidden from desktop entirely, not merely shrunk. */}
        <Flex
          display={{ base: 'flex', md: 'none' }}
          align="center"
          gap={2}
          px={3}
          py={2}
          borderBottomWidth="1px"
          borderColor="border"
          bg="bg.panel"
          position="sticky"
          top={0}
          zIndex={10}
        >
          <IconButton
            aria-label="Open navigation"
            variant="ghost"
            size="sm"
            onClick={() => setDrawerOpen(true)}
          >
            <LuMenu />
          </IconButton>
          <Text fontWeight="semibold" fontSize="sm" truncate>
            {title}
          </Text>
        </Flex>

        {children}
      </Box>

      {/*
        The collapse control lives on the desktop rail's edge rather than inside it, so
        it is in the same place whether the rail is showing labels or icons — a control
        that moves when you use it is one people stop finding.
      */}
      <Box
        display={{ base: 'none', md: 'block' }}
        position="fixed"
        bottom={4}
        left={collapsed ? '2.4rem' : '13.6rem'}
        zIndex={5}
        transition="left 0.12s"
      >
        <IconButton
          aria-label={collapsed ? 'Expand the sidebar' : 'Collapse the sidebar'}
          aria-pressed={collapsed}
          size="2xs"
          variant="outline"
          bg="bg.panel"
          borderRadius="full"
          onClick={toggleCollapsed}
        >
          {collapsed ? <LuPanelLeftOpen /> : <LuPanelLeftClose />}
        </IconButton>
      </Box>

      <DrawerRoot
        open={drawerOpen}
        onOpenChange={(event) => setDrawerOpen(event.open)}
        placement="start"
        size="xs"
      >
        <DrawerBackdrop />
        <DrawerContent>
          {/* Always expanded in the drawer: it has the width, and an icon rail in a
              slide-over is a puzzle rather than a navigation. A nested provider is what
              lets the same element mean something different here. */}
          <Box onClick={() => setDrawerOpen(false)}>
            <SidebarCollapseProvider collapsed={false}>{sidebar}</SidebarCollapseProvider>
          </Box>
        </DrawerContent>
      </DrawerRoot>
    </Flex>
  );
}

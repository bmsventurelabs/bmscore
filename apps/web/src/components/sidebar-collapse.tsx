'use client';

import { createContext, useContext } from 'react';

/**
 * Whether the rail is showing labels or icons.
 *
 * A context rather than a prop, because of a boundary rule that is easy to trip over:
 * **a function cannot be passed from a Server Component to a Client Component.** The
 * first attempt had `ResponsiveShell` take `sidebar={(collapsed) => <AppSidebar …/>}`,
 * which is exactly that, and fails at render with "Functions cannot be passed directly
 * to Client Components" — the same rule that stops a component being passed as a prop.
 *
 * With a context the sidebar is an ordinary rendered element that the shell can place in
 * two positions, and each position decides what `collapsed` means there. The drawer
 * nests its own provider forcing `false`, because a slide-over has the width and an icon
 * rail inside one is a puzzle rather than a navigation.
 */
const SidebarCollapseContext = createContext<boolean | undefined>(undefined);

export function SidebarCollapseProvider({
  collapsed,
  children,
}: {
  collapsed: boolean;
  children: React.ReactNode;
}) {
  return (
    <SidebarCollapseContext.Provider value={collapsed}>{children}</SidebarCollapseContext.Provider>
  );
}

/**
 * The collapse state, or the route's default when there is no provider.
 *
 * The fallback matters: `AppSidebar` is rendered by a Server Component, so it must
 * produce sensible markup before any provider exists on the first paint.
 */
export function useSidebarCollapsed(fallback: boolean): boolean {
  return useContext(SidebarCollapseContext) ?? fallback;
}

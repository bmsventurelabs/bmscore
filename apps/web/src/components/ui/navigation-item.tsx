'use client';

import { chakra } from '@chakra-ui/react';
import { navigationItem } from '@/theme/recipes';

/**
 * The styled element behind every navigable row and tab in the app.
 *
 * Built with the `chakra` factory rather than `useRecipe` so the variants arrive as
 * ordinary typed props — `variant="tab"`, `collapsed` — and a call site that invents a
 * variant fails at compile time instead of silently rendering unstyled.
 *
 * Always rendered with `asChild` over a `NextLink`, so the navigation stays a real
 * anchor: middle-click, copy-link and the browser's own back button all keep working,
 * which client-side tab state gives up.
 */
export const NavigationItem = chakra('a', navigationItem);

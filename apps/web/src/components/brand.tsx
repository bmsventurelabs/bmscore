'use client';

import NextLink from 'next/link';
import { Box, Flex, Heading, Link as ChakraLink } from '@chakra-ui/react';

/**
 * The wordmark, and its reduction.
 *
 * A file of its own, rendered by `AppSidebar`, rather than the `header` node the sidebar
 * used to take as a prop. That prop existed so the workspace shell could put a back-arrow
 * here instead, and there is no second shell any more — keeping it would have left the
 * *caller* deciding what a 3.25rem rail should show.
 *
 * Separate from `app-sidebar.tsx` so it can be tested: the sidebar imports Server Actions
 * that pull in `server-only`, which throws the moment jsdom touches it.
 *
 * Collapsed, the wordmark becomes a mark. Rendering "bmscore" into 3.25rem does not
 * shrink it, it wraps it — "bm / sco / re" down the rail, which is what shipped until
 * collapsing inside a workspace made it easy to see.
 *
 * A link either way. The brand in the top-left going home is a convention people try
 * without being told, and this one used to be inert text.
 */
export function Brand({ collapsed }: { collapsed: boolean }) {
  return (
    <ChakraLink
      asChild
      display="flex"
      alignItems="center"
      justifyContent={collapsed ? 'center' : 'flex-start'}
      borderRadius="l2"
      _hover={{ textDecoration: 'none' }}
      aria-label="bmscore — go to Home"
    >
      <NextLink href="/home">
        {collapsed ? (
          <Flex
            align="center"
            justify="center"
            boxSize="2.25rem"
            borderRadius="l2"
            bg="brand.primary"
            color="brand.primaryFg"
            fontWeight="bold"
            fontSize="sm"
            lineHeight={1}
            /* Decorative: `aria-label` on the link already names the destination, and
               a screen reader announcing "b" before it is noise. */
            aria-hidden
          >
            b
          </Flex>
        ) : (
          <Box px={1}>
            <Heading size="md" letterSpacing="tight" color="fg">
              bmscore
            </Heading>
          </Box>
        )}
      </NextLink>
    </ChakraLink>
  );
}

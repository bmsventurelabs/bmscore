import { Box, Container } from '@chakra-ui/react';

/**
 * The organisation dashboard's page gutter.
 *
 * A layout of its own, holding nothing but the measure, because the shell above it is
 * now shared with the workspace subtree and a workspace tool must reach the edges. This
 * used to be a `<Container>` inside `(org)/layout.tsx`, which meant every full-bleed
 * surface had to fight its way back out of it.
 *
 * `(dashboard)` is a route group, so nothing here appears in a URL: `/home` is still
 * `/home`. Fetches nothing — the shell above already resolved everything these pages
 * share, and `cache()` hands them the same answer.
 */
export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  return (
    <Box flex="1" minH={0} overflowY="auto">
      <Container maxW="6xl" py={{ base: 6, md: 8 }} px={{ base: 4, md: 8 }}>
        {children}
      </Container>
    </Box>
  );
}

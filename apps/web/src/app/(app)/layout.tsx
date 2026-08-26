import { Box, Button, Container, Flex, Heading, Text } from '@chakra-ui/react';
import { logoutAction } from '@/lib/server/logout';
import { resolveOrganisation } from '@/lib/server/organisation';

/**
 * The organisation-scoped app shell.
 *
 * Deliberately bare for now — it establishes the guard/resolve boundary that every
 * page inside it depends on, not the finished chrome. The real navigation, org
 * switcher and branding get built once there are pages to hang them off.
 *
 * Note what it does *not* do: it never reads a tenant database, never resolves a
 * tenant runtime, and never trusts the organisation id it renders. It asks the API
 * which organisations this session may see, and shows one of those.
 */
export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const { selected, organisations } = await resolveOrganisation('/dashboard');

  return (
    <Flex direction="column" minH="100dvh">
      <Box as="header" borderBottomWidth="1px" borderColor="border" bg="bg.panel">
        <Container maxW="7xl" py={3}>
          <Flex align="center" justify="space-between" gap={4}>
            <Heading size="md">bmscore</Heading>
            <Flex align="center" gap={4}>
              <Text fontSize="sm" color="fg.muted">
                {selected.name}
                {organisations.length > 1 ? ` · ${organisations.length} organisations` : ''}
              </Text>
              {/* A plain form posting to a Server Action: no client JS involved. */}
              <form action={logoutAction}>
                <Button type="submit" variant="outline" size="sm">
                  Sign out
                </Button>
              </form>
            </Flex>
          </Flex>
        </Container>
      </Box>

      <Box as="main" id="main" flex="1">
        <Container maxW="7xl" py={{ base: 6, md: 8 }}>
          {children}
        </Container>
      </Box>
    </Flex>
  );
}

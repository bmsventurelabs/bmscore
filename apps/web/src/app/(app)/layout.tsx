import { Box, Button, Container, Flex, Heading, NativeSelect, Text } from '@chakra-ui/react';
import { logoutAction } from '@/lib/server/logout';
import { resolveWorkspace } from '@/lib/server/workspace';
import { switchWorkspaceAction } from '@/lib/server/workspace-switch';

/**
 * The workspace-scoped app shell.
 *
 * Still deliberately bare — it establishes the guard/resolve boundary every page inside
 * it depends on, not the finished chrome. The workspace switcher arrives before the
 * organisation switcher only because workspaces are the thing you change often; most
 * people belong to one organisation and several departments.
 *
 * Note what it does *not* do: it never reads a tenant database, never resolves a tenant
 * runtime, and never trusts the organisation or workspace it renders. It asks the API
 * which of each this session may see, and shows one of those.
 */
export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const { selected, organisations, workspaces, selected_workspace } =
    await resolveWorkspace('/dashboard');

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

              {/*
                Only when there is a choice to make. One workspace is the common case and
                a select with a single option is noise.

                A plain form posting to a Server Action, submitted on change — the same
                no-client-JS pattern as Sign out. `key` is what travels, never the id:
                the id is an internal detail and the API addresses workspaces by key.
              */}
              {workspaces.length > 1 ? (
                <form action={switchWorkspaceAction}>
                  <Flex align="center" gap={1}>
                    <NativeSelect.Root size="sm" width="auto">
                      <NativeSelect.Field
                        name="workspace_key"
                        defaultValue={selected_workspace.key}
                        aria-label="Workspace"
                      >
                        {workspaces.map((workspace) => (
                          <option key={workspace.key} value={workspace.key}>
                            {workspace.name}
                          </option>
                        ))}
                      </NativeSelect.Field>
                      <NativeSelect.Indicator />
                    </NativeSelect.Root>
                    <Button type="submit" variant="ghost" size="sm">
                      Switch
                    </Button>
                  </Flex>
                </form>
              ) : (
                <Text fontSize="sm" color="fg.muted">
                  {selected_workspace.name}
                </Text>
              )}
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

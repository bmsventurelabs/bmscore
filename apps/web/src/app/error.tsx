'use client';

import { useEffect } from 'react';
import NextLink from 'next/link';
import { Button, Code, Container, Flex, Heading, Stack, Text } from '@chakra-ui/react';
import { LuArrowLeft, LuRefreshCw } from 'react-icons/lu';

/**
 * The app-wide error boundary. There was none before this, which meant
 * `NoWorkspaceError` — a user in an organisation but in none of its workspaces, an
 * ordinary administrative state — surfaced as an unstyled crash.
 *
 * `digest` is all Next.js gives the client for a server-side throw; the message itself
 * stays on the server. Showing it lets a user quote something a log search can find,
 * without putting a stack trace in the browser.
 */
export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  const isNoWorkspace = error.message.includes('not a member of any workspace');

  return (
    <Container maxW="lg" py={20}>
      <Stack gap={4} align="flex-start">
        <Heading size="lg">{isNoWorkspace ? 'No workspace yet' : 'Something went wrong'}</Heading>
        <Text color="fg.muted">
          {isNoWorkspace
            ? 'You are a member of this organisation but have not been added to any of its workspaces. An organisation owner or admin can add you to one.'
            : 'The page could not be loaded. Trying again often works; if it does not, quote the reference below.'}
        </Text>
        {!isNoWorkspace && error.digest ? (
          <Code fontSize="xs">reference: {error.digest}</Code>
        ) : null}
        <Flex gap={2}>
          <Button onClick={reset} size="sm">
            <LuRefreshCw /> Try again
          </Button>
          <Button asChild variant="outline" size="sm">
            <NextLink href="/home">
              <LuArrowLeft /> Home
            </NextLink>
          </Button>
        </Flex>
      </Stack>
    </Container>
  );
}

import NextLink from 'next/link';
import { Button, Container, Heading, Stack, Text } from '@chakra-ui/react';
import { LuArrowLeft } from 'react-icons/lu';

/**
 * Reached both by a genuinely missing route and by `notFound()` in the workspace
 * layout, which is where an unreachable workspace key lands. The copy covers both
 * without guessing which: the API refuses to distinguish "no such workspace" from
 * "not yours", and it would be careless for this page to leak the difference the API
 * was careful not to.
 */
export default function NotFound() {
  return (
    <Container maxW="lg" py={20}>
      <Stack gap={4} align="flex-start">
        <Heading size="lg">Not found</Heading>
        <Text color="fg.muted">
          This page does not exist, or it belongs to a workspace or organisation you do not have
          access to.
        </Text>
        <Button asChild variant="outline" size="sm">
          <NextLink href="/home">
            <LuArrowLeft /> Back to your organisation
          </NextLink>
        </Button>
      </Stack>
    </Container>
  );
}

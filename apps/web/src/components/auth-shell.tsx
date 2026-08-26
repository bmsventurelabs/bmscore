import { Box, Flex, Heading, Span, Stack, Text } from '@chakra-ui/react';
import { LuLock } from 'react-icons/lu';
import type { IconType } from 'react-icons';

interface AuthShellProps {
  title: string;
  description?: string;
  icon?: IconType;
  children: React.ReactNode;
  footer?: React.ReactNode;
}

/**
 * The chrome shared by every unauthenticated screen, plus `organisations/new`.
 *
 * These pages have no app shell — this component *is* their layout, which is why
 * it owns the full-viewport ground rather than sitting inside one.
 *
 * Structure is carried over from the SvelteKit original; the BMS brand it used to
 * carry (black/orange, square corners, 56px controls, Segoe UI) is deliberately
 * not reproduced yet. Chakra's defaults stand in until the theme is built.
 */
export function AuthShell({
  title,
  description,
  icon: Icon = LuLock,
  children,
  footer,
}: AuthShellProps) {
  return (
    <Flex minH="100dvh" direction="column" align="center" justify="center" bg="bg.subtle" p={4}>
      <Box w="full" maxW="md" bg="bg.panel" shadow="lg" rounded="l3" p={{ base: 8, sm: 10 }}>
        <Stack align="center" textAlign="center" gap={0}>
          <Span
            display="inline-flex"
            alignItems="center"
            justifyContent="center"
            boxSize={14}
            mb={5}
            rounded="l2"
            bg="bg.inverted"
            color="fg.inverted"
          >
            <Icon size={24} aria-hidden />
          </Span>
          <Heading as="h1" size="2xl">
            {title}
          </Heading>
          {description ? (
            <Text mt={2} fontSize="sm" color="fg.muted">
              {description}
            </Text>
          ) : null}
        </Stack>

        <Stack mt={8} gap={5}>
          {children}
        </Stack>

        {footer ? (
          <Box mt={8} textAlign="center" fontSize="sm" color="fg.muted">
            {footer}
          </Box>
        ) : null}
      </Box>
    </Flex>
  );
}

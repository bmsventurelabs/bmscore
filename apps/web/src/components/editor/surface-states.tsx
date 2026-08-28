import { Box, Flex, Icon, Spinner, Stack, Text } from '@chakra-ui/react';
import { LuTriangleAlert } from 'react-icons/lu';

/**
 * What a working surface shows when it has nothing to show yet, or cannot.
 *
 * These belong in the design system rather than in each tool because the three tools
 * fail and load in the same shapes, and three independently written "something went
 * wrong" panels is how a product ends up with three different tones of voice for the
 * same event. `EmptyState` already covers the third case — a surface that loaded fine
 * and is genuinely empty — and is not duplicated here.
 *
 * Both fill their parent, so they are dropped straight into an `EditorSurface.Body`
 * without the caller sizing them.
 */

export function LoadingSurface({ label = 'Loading…' }: { label?: string }) {
  return (
    <Flex flex="1" minH={0} align="center" justify="center" direction="column" gap={3} p={8}>
      <Spinner size="md" color="fg.subtle" />
      {/* Announced, not just drawn: a spinner is invisible to a screen reader. */}
      <Text fontSize="sm" color="fg.muted" role="status" aria-live="polite">
        {label}
      </Text>
    </Flex>
  );
}

/**
 * A surface that could not load.
 *
 * `detail` is for what the server actually said. Showing it matters more here than it
 * would in a consumer product: the failures this app produces are things like a filter
 * naming a deleted field or an agent lacking a grant, and the message is the difference
 * between a person fixing it and a person filing a ticket.
 */
export function ErrorSurface({
  title = 'This could not be loaded',
  detail,
  action,
}: {
  title?: string;
  detail?: string;
  action?: React.ReactNode;
}) {
  return (
    <Flex flex="1" minH={0} align="center" justify="center" p={8}>
      <Stack align="center" textAlign="center" gap={3} maxW="md">
        <Box
          display="flex"
          alignItems="center"
          justifyContent="center"
          boxSize={11}
          borderRadius="l3"
          bg="bg.subtle"
          color="status.error"
        >
          <Icon asChild boxSize={5}>
            <LuTriangleAlert />
          </Icon>
        </Box>
        <Stack gap={1}>
          <Text fontWeight="semibold">{title}</Text>
          {detail ? (
            <Text fontSize="sm" color="fg.muted">
              {detail}
            </Text>
          ) : null}
        </Stack>
        {action ? <Box pt={1}>{action}</Box> : null}
      </Stack>
    </Flex>
  );
}

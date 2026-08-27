import { Box, Card, Icon, Stack, Text } from '@chakra-ui/react';

interface EmptyStateProps {
  /**
   * A rendered element (`<LuTable />`), not a component (`LuTable`).
   *
   * Chakra's own components are Client Components, so a *component* reaching one as a
   * prop from a Server Component fails at render with "Functions cannot be passed
   * directly to Client Components" — a React component is a function, and functions do
   * not cross that boundary. An element does.
   */
  icon: React.ReactNode;
  title: string;
  description: string;
  action?: React.ReactNode;
}

/**
 * The "there is nothing here" card.
 *
 * Used for genuinely empty lists *and* for the two sections the product does not have
 * yet (Integrations, agent Channels). In the second case the description says plainly
 * that nothing is implemented, rather than implying the feature exists and is merely
 * unconfigured — a stub that lies about its own state is worse than an absent menu item.
 */
export function EmptyState({ icon, title, description, action }: EmptyStateProps) {
  return (
    <Card.Root>
      <Card.Body>
        <Stack align="center" textAlign="center" gap={3} py={10} px={6}>
          <Box
            display="flex"
            alignItems="center"
            justifyContent="center"
            boxSize={11}
            borderRadius="l3"
            bg="bg.subtle"
            color="fg.muted"
          >
            <Icon asChild boxSize={5}>
              {icon}
            </Icon>
          </Box>
          <Stack gap={1}>
            <Text fontWeight="semibold">{title}</Text>
            <Text fontSize="sm" color="fg.muted" maxW="lg">
              {description}
            </Text>
          </Stack>
          {action ? <Box pt={1}>{action}</Box> : null}
        </Stack>
      </Card.Body>
    </Card.Root>
  );
}

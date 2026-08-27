import { Flex, Heading, Stack, Text } from '@chakra-ui/react';

interface PageHeaderProps {
  title: string;
  description?: string;
  /** Top-right slot — the "Create" button on most index pages. */
  actions?: React.ReactNode;
}

export function PageHeader({ title, description, actions }: PageHeaderProps) {
  return (
    <Flex align="flex-start" justify="space-between" gap={4} wrap="wrap">
      <Stack gap={1} minW={0}>
        <Heading as="h1" size="xl">
          {title}
        </Heading>
        {description ? (
          <Text fontSize="sm" color="fg.muted">
            {description}
          </Text>
        ) : null}
      </Stack>
      {actions ? <Flex gap={2}>{actions}</Flex> : null}
    </Flex>
  );
}

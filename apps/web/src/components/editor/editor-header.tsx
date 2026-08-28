import { Flex, Stack, Text } from '@chakra-ui/react';
import * as EditorSurface from './editor-surface';

/**
 * The title bar of a working surface: what you have open, what state it is in, and the
 * one or two things you can do to it.
 *
 * `status` is a slot rather than a string so a caller can put a `StatusBadge`, a version
 * chip, or both in it without this component learning what any of them mean.
 *
 * `actions` sits right and wraps under the title on a narrow screen rather than
 * overflowing into whatever is beside it — that behaviour is in the `editorSurface`
 * recipe's `header` slot, not here, so every header wraps the same way.
 */
export function EditorHeader({
  title,
  subtitle,
  status,
  actions,
}: {
  title: string;
  /** One line under the title. A description, or the record's key. */
  subtitle?: string;
  status?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <EditorSurface.Header>
      <Stack gap={0} minW={0}>
        <Flex align="center" gap={2} minW={0}>
          <Text fontWeight="semibold" truncate>
            {title}
          </Text>
          {status}
        </Flex>
        {subtitle ? (
          <Text fontSize="xs" color="fg.muted" truncate>
            {subtitle}
          </Text>
        ) : null}
      </Stack>
      {actions ? (
        <Flex gap={2} align="center" flexShrink={0}>
          {actions}
        </Flex>
      ) : null}
    </EditorSurface.Header>
  );
}

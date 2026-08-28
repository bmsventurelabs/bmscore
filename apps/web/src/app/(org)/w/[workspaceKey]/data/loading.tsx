import { Flex } from '@chakra-ui/react';
import { LoadingSurface } from '@/components/editor';

/**
 * Shown while a table's records are being fetched.
 *
 * Beside `layout.tsx` rather than above it, so the table list stays on screen and only
 * the grid area is replaced. Switching table should look like the grid catching up, not
 * like leaving Data.
 */
export default function DataLoading() {
  return (
    <Flex direction="column" flex="1" minW={0} minH={0} bg="bg.panel">
      <LoadingSurface label="Loading records…" />
    </Flex>
  );
}

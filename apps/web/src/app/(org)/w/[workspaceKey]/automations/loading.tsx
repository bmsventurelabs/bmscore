import { Flex } from '@chakra-ui/react';
import { LoadingSurface } from '@/components/editor';

/** Shown while an automation's definition and runs are fetched. The list stays put. */
export default function AutomationsLoading() {
  return (
    <Flex direction="column" flex="1" minW={0} minH={0} bg="bg.panel">
      <LoadingSurface label="Loading automation…" />
    </Flex>
  );
}

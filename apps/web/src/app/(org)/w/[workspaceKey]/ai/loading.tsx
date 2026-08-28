import { Flex } from '@chakra-ui/react';
import { LoadingSurface } from '@/components/editor';

/** Shown while an agent's versions, permissions and threads are fetched. */
export default function AiLoading() {
  return (
    <Flex direction="column" flex="1" minW={0} minH={0} bg="bg.panel">
      <LoadingSurface label="Loading agent…" />
    </Flex>
  );
}

import { Container, Flex, Spinner } from '@chakra-ui/react';

export default function Loading() {
  return (
    <Container maxW="6xl" py={20}>
      <Flex justify="center">
        <Spinner size="lg" color="fg.muted" />
      </Flex>
    </Container>
  );
}

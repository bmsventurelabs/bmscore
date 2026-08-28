import { Link as ChakraLink } from '@chakra-ui/react';

/**
 * "Skip to content", visible only when focused.
 *
 * `AppMain` has set `id="main"` since the shell was written and nothing targeted it —
 * so a keyboard user has had to tab through every navigation item on every page to
 * reach the content. This is the anchor that was missing.
 *
 * Positioned off-screen rather than `display: none`: a hidden element is not focusable,
 * which would make the link unreachable by exactly the people it is for. It comes back
 * into view on `:focus-visible`, which is the first thing Tab lands on.
 */
export function SkipLink() {
  return (
    <ChakraLink
      href="#main"
      position="absolute"
      left={3}
      top={3}
      zIndex={100}
      px={3}
      py={2}
      rounded="l2"
      bg="bg.panel"
      borderWidth="1px"
      borderColor="border.emphasized"
      fontSize="sm"
      fontWeight="medium"
      shadow="md"
      // Off-screen until focused. `clip-path` rather than `left: -9999px` so the element
      // keeps its place in the layout and does not widen the document.
      css={{
        clipPath: 'inset(50%)',
        '&:focus-visible': { clipPath: 'none' },
      }}
    >
      Skip to content
    </ChakraLink>
  );
}

import { render as rtlRender, type RenderOptions } from '@testing-library/react';
import { ChakraProvider } from '@chakra-ui/react';
import { system } from '@/theme/system';

/**
 * Renders a component inside the app's real Chakra system.
 *
 * The *real* one, not `defaultSystem`: these components ask for `bg.selected`,
 * `variant="tab"` and `collapsed`, none of which exist in the stock preset. Rendering
 * against the default would silently drop every recipe and let a test pass while the app
 * rendered unstyled.
 *
 * `ColorModeProvider` is deliberately absent. next-themes reads `localStorage` and
 * writes a class on `<html>` after mount, which is state leaking between tests for no
 * benefit — nothing here asserts on colour.
 */
export function render(ui: React.ReactElement, options?: Omit<RenderOptions, 'wrapper'>) {
  return rtlRender(ui, {
    wrapper: ({ children }) => <ChakraProvider value={system}>{children}</ChakraProvider>,
    ...options,
  });
}

export * from '@testing-library/react';

'use client';

/**
 * The Chakra + colour-mode provider.
 *
 * **This file used to be a generated snippet**, and comments in `app/layout.tsx` and
 * `globals.css` used to point at that fact to explain why neither of them put anything
 * here: a custom system injected into a generated file would be reverted the next time
 * the snippet was regenerated. That reasoning held for exactly as long as there was no
 * custom system.
 *
 * There is one now — `src/theme/system.ts` — so the file is hand-written, is not
 * regenerable, and is where the system is applied. If a future Chakra CLI snippet is
 * pulled down, it must not overwrite this.
 */

import { ChakraProvider } from '@chakra-ui/react';
import { system } from '@/theme/system';
import { ColorModeProvider, type ColorModeProviderProps } from './color-mode';

export function Provider(props: ColorModeProviderProps) {
  return (
    <ChakraProvider value={system}>
      <ColorModeProvider {...props} />
    </ChakraProvider>
  );
}

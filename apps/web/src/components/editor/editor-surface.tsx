'use client';

import {
  createSlotRecipeContext,
  type HTMLChakraProps,
  type RecipeVariantProps,
} from '@chakra-ui/react';
import type { editorSurface } from '@/theme/slot-recipes';

/**
 * The full-height working surface every tool is built on.
 *
 *     <EditorSurface.Root scroll="contain">
 *       <EditorSurface.Header>…</EditorSurface.Header>
 *       <EditorSurface.Toolbar>…</EditorSurface.Toolbar>
 *       <EditorSurface.Body>…</EditorSurface.Body>
 *     </EditorSurface.Root>
 *
 * The slots share a styles context rather than each carrying its own copy, which is what
 * makes the header height, the toolbar height and the body's `flex: 1; min-height: 0`
 * one decision instead of three that have to be kept in agreement. `theme/slot-recipes.ts`
 * is where that decision lives and why.
 *
 * `scroll="auto"` lets the body scroll as one — configuration forms, lists.
 * `scroll="contain"` gives the scrolling to something inside it — a grid, a canvas, a
 * split view — and is the reason this is a variant and not a fixed style.
 *
 * A Client Component because `createSlotRecipeContext` builds a React context, which
 * cannot be created during a server render. Nothing here is interactive; the boundary is
 * the styling mechanism's, not the component's.
 */
const { withProvider, withContext } = createSlotRecipeContext({ key: 'editorSurface' });

type SurfaceVariants = RecipeVariantProps<typeof editorSurface>;

export type EditorSurfaceRootProps = HTMLChakraProps<'div', SurfaceVariants>;

/*
  Exported one by one, and assembled into `EditorSurface` by `export * as` in the barrel.

  **Not** `export const EditorSurface = { Root, Header, … }`. A `'use client'` module's
  exports become *client references* when a Server Component imports them, and a
  reference to a plain object is not something property access survives: `EditorSurface`
  arrives as a proxy, `EditorSurface.Root` comes back `undefined`, and React throws
  "Element type is invalid… but got: undefined" from whichever page rendered it. A module
  namespace built by `export * as` gives each part its own reference, which is why Chakra
  ships `Dialog.Root` and `Splitter.Root` that way too.
*/
export const Root = withProvider<HTMLDivElement, EditorSurfaceRootProps>('div', 'root');
export const Header = withContext<HTMLDivElement, HTMLChakraProps<'div'>>('div', 'header');
export const Toolbar = withContext<HTMLDivElement, HTMLChakraProps<'div'>>('div', 'toolbar');
export const Body = withContext<HTMLDivElement, HTMLChakraProps<'div'>>('div', 'body');

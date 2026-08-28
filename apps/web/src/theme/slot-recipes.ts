/**
 * The two multi-part shapes every tool is built out of.
 *
 * Slot recipes rather than recipes because the parts have to agree with each other. The
 * thing that makes Data, Automations and AI feel like one product is not that their
 * headers are the same colour — it is that a header is 3.25rem in all three, that the
 * body underneath it is the one element allowed to scroll, and that neither of those is
 * re-derived per tool. Splitting them into three independent recipes would let a header
 * change height without its body noticing.
 *
 * ## The full-height contract
 *
 * `root` is a fixed-height flex column; `header` and `toolbar` are `flexShrink: 0`;
 * `body` is `flex: 1` **and `minHeight: 0`**. The zero minimum is the part that is easy
 * to leave out and impossible to spot afterwards: without it a flex child refuses to
 * shrink below its content, so a long table pushes the pagination off the bottom of the
 * screen instead of scrolling inside itself. `record-grid.tsx` learned this the hard
 * way; encoding it here is what stops the next surface learning it again.
 */
import { defineSlotRecipe } from '@chakra-ui/react';

export const editorSurface = defineSlotRecipe({
  className: 'bms-editor',
  slots: ['root', 'header', 'toolbar', 'body'],
  base: {
    root: {
      display: 'flex',
      flexDirection: 'column',
      flex: '1',
      minWidth: 0,
      minHeight: 0,
      bg: 'bg.panel',
      overflow: 'hidden',
    },
    header: {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 3,
      rowGap: 2,
      /* Wraps rather than overflows: three columns need width, and on a narrow screen
         the actions have to drop under the title instead of spilling into the panel
         beside them. */
      flexWrap: 'wrap',
      flexShrink: 0,
      minHeight: 'workspaceHeader',
      px: 4,
      py: 2.5,
      borderBottomWidth: '1px',
      borderColor: 'border',
    },
    toolbar: {
      display: 'flex',
      alignItems: 'center',
      gap: 1,
      flexShrink: 0,
      minHeight: 'workspaceNav',
      px: 4,
      py: 1.5,
      borderBottomWidth: '1px',
      borderColor: 'border',
      overflowX: 'auto',
      /* Once one axis is not `visible` the other computes to `auto` rather than staying
         visible, so `overflowX` alone was quietly giving tab strips a vertical
         scrollbar of their own. */
      overflowY: 'hidden',
    },
    body: {
      flex: '1',
      minHeight: 0,
      minWidth: 0,
      display: 'flex',
      flexDirection: 'column',
    },
  },
  variants: {
    /** How the body treats content taller than it is. */
    scroll: {
      /** The body scrolls as one. Configuration forms, lists. */
      auto: { body: { overflowY: 'auto' } },
      /** Something inside owns the scrolling — a grid, a canvas, a split view. */
      contain: { body: { overflow: 'hidden' } },
    },
  },
  defaultVariants: { scroll: 'auto' },
});

/**
 * The right-hand configuration column: workflow step inspector, agent configuration.
 *
 * `section` carries its own bottom rule rather than the caller adding dividers, so a
 * panel with four sections cannot end up with three of them separated and one not.
 */
export const inspectorPanel = defineSlotRecipe({
  className: 'bms-inspector',
  slots: ['root', 'header', 'body', 'section', 'sectionTitle'],
  base: {
    root: {
      display: 'flex',
      flexDirection: 'column',
      flexShrink: 0,
      minHeight: 0,
      width: 'inspector',
      bg: 'bg.panel',
      borderLeftWidth: '1px',
      borderColor: 'border',
      xl: { width: 'inspectorWide' },
    },
    header: {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 2,
      flexShrink: 0,
      minHeight: 'workspaceNav',
      px: 3,
      borderBottomWidth: '1px',
      borderColor: 'border',
      fontSize: 'sm',
      fontWeight: 'semibold',
    },
    body: { flex: '1', minHeight: 0, overflowY: 'auto' },
    section: {
      px: 3,
      py: 3,
      borderBottomWidth: '1px',
      borderColor: 'border',
      _last: { borderBottomWidth: 0 },
    },
    sectionTitle: {
      fontSize: '2xs',
      fontWeight: 'bold',
      letterSpacing: 'wider',
      textTransform: 'uppercase',
      color: 'fg.muted',
      pb: 2,
    },
  },
  variants: {
    /** Which side the panel is docked to. A step library sits on the left. */
    side: {
      start: { root: { borderLeftWidth: 0, borderRightWidth: '1px' } },
      end: {},
    },
    width: {
      narrow: { root: { width: 'editorSidebar', xl: { width: 'editorSidebar' } } },
      standard: {},
    },
  },
  defaultVariants: { side: 'end', width: 'standard' },
});

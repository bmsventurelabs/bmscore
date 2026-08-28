/**
 * Recipes for the controls that recur across all three tools.
 *
 * A recipe rather than a shared component where the thing being repeated is *styling* on
 * an element whose markup differs each time. `navigationItem` is the clearest case: the
 * sidebar renders a `NextLink`, the workspace nav renders a `NextLink`, the record-type
 * tabs render a `NextLink`, and the agent list renders one too — same visual language,
 * four different structures, six places it was written out by hand.
 *
 * ## Selection is an attribute, not a variant
 *
 * Every recipe here reads `&[data-selected]` rather than taking `variant="active"`.
 * Selection composes with *all* the other variants — a rail row, a tab and a list row
 * can each be the selected one — so making it a variant would mean a cross product, and
 * whoever added the seventh variant would have to remember to add its active twin.
 */
import { defineRecipe } from '@chakra-ui/react';

/**
 * One navigable row or tab.
 *
 * `rail` is a sidebar row, `list` a row in a tool's secondary panel, `tab` a horizontal
 * underlined tab. The three differ in how they mark selection — fill, fill, and an
 * underline — which is the whole reason they are variants and not one style.
 */
export const navigationItem = defineRecipe({
  className: 'bms-nav-item',
  base: {
    display: 'flex',
    alignItems: 'center',
    gap: '2.5',
    minW: 0,
    fontSize: 'sm',
    fontWeight: 'medium',
    color: 'fg.muted',
    textDecoration: 'none',
    transition: 'background-color 0.12s, color 0.12s, border-color 0.12s',
    cursor: 'pointer',
    _hover: { color: 'fg', textDecoration: 'none' },
    '&[data-selected]': { color: 'fg', fontWeight: 'semibold' },
  },
  variants: {
    variant: {
      rail: {
        px: 3,
        py: 2,
        borderRadius: 'l2',
        _hover: { bg: 'bg.emphasized', color: 'fg', textDecoration: 'none' },
        '&[data-selected]': {
          bg: 'bg.selected',
          color: 'fg.selected',
          fontWeight: 'semibold',
          _hover: { bg: 'bg.selected' },
        },
      },
      list: {
        px: 2.5,
        py: 2,
        borderRadius: 'l2',
        alignItems: 'flex-start',
        _hover: { bg: 'bg.emphasized', color: 'fg', textDecoration: 'none' },
        '&[data-selected]': {
          bg: 'bg.selected',
          color: 'fg.selected',
          _hover: { bg: 'bg.selected' },
        },
      },
      tab: {
        px: 3,
        py: 2.5,
        whiteSpace: 'nowrap',
        borderBottomWidth: '2px',
        /*
          Transparent rather than absent. An inactive tab with no border is two pixels
          shorter than the active one, so the whole strip jogs as selection moves.
        */
        borderColor: 'transparent',
        mb: '-1px',
        '&[data-selected]': {
          color: 'fg',
          borderColor: 'brand.primary',
          fontWeight: 'semibold',
        },
      },
    },
    /** Icons only, with the label moved into a tooltip by the caller. */
    collapsed: {
      true: {
        justifyContent: 'center',
        gap: 0,
        px: 0,
        width: '2.25rem',
        height: '2.25rem',
      },
    },
  },
  defaultVariants: { variant: 'rail' },
});

/**
 * A control in an editor toolbar or header.
 *
 * Denser than `Button` and quieter: a toolbar is a row of ten of these, and ten default
 * buttons is a wall. `emphasis="primary"` is the one action on the row that commits
 * something — Save, Publish, Add record.
 */
export const toolbarButton = defineRecipe({
  className: 'bms-toolbar-button',
  base: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 1.5,
    height: '1.75rem',
    px: 2,
    borderRadius: 'l2',
    fontSize: 'xs',
    fontWeight: 'medium',
    lineHeight: 1,
    whiteSpace: 'nowrap',
    color: 'fg.muted',
    cursor: 'pointer',
    transition: 'background-color 0.12s, color 0.12s, border-color 0.12s',
    _hover: { bg: 'bg.emphasized', color: 'fg' },
    _disabled: { opacity: 0.4, cursor: 'not-allowed', _hover: { bg: 'transparent' } },
    '&[data-selected]': { bg: 'bg.selected', color: 'fg.selected' },
  },
  variants: {
    emphasis: {
      ghost: {},
      outline: {
        borderWidth: '1px',
        borderColor: 'border',
        bg: 'bg.panel',
        _hover: { borderColor: 'border.strong', bg: 'bg.panel', color: 'fg' },
      },
      primary: {
        bg: 'brand.primary',
        color: 'brand.primaryFg',
        _hover: { bg: 'brand.primary', opacity: 0.9, color: 'brand.primaryFg' },
      },
    },
  },
  defaultVariants: { emphasis: 'ghost' },
});

/**
 * The card React Flow draws for one step.
 *
 * Here rather than in the canvas because the category tones are a *product* statement —
 * orange means an agent is involved, wherever it appears — and burying them in
 * `flow-canvas.tsx` would mean the automations list and the run viewer each inventing
 * their own version of the same mapping.
 *
 * The tone is carried by a top accent and the icon, never by the card's fill: eight
 * saturated cards on one canvas is a colour chart, not a workflow.
 */
export const workflowNode = defineRecipe({
  className: 'bms-workflow-node',
  base: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    textAlign: 'left',
    px: 3,
    py: 2.5,
    borderWidth: '1px',
    borderColor: 'border',
    borderRadius: 'l2',
    bg: 'bg.panel',
    /*
      Explicit, and not optional. This renders a `<button>`, which inherits the user
      agent's `buttontext` colour rather than the page's — dark in both colour modes. In
      light mode that happened to look deliberate; in dark mode the node's own name
      simply vanished, leaving the category label and the subject with a gap between them.
    */
    color: 'fg',
    boxShadow: 'xs',
    transition: 'border-color 0.12s, box-shadow 0.12s',
    _before: {
      content: '""',
      position: 'absolute',
      insetInline: '-1px',
      top: '-1px',
      height: '3px',
      borderTopRadius: 'l2',
      bg: 'var(--node-accent)',
    },
    _hover: { borderColor: 'border.strong' },
    '&[data-selected]': {
      borderColor: 'border.selected',
      boxShadow: 'sm',
    },
    '&[data-invalid]': { borderColor: 'status.error' },
  },
  variants: {
    tone: {
      trigger: { '--node-accent': 'colors.brand.primary' },
      data: { '--node-accent': 'colors.status.info' },
      ai: { '--node-accent': 'colors.brand.ai' },
      logic: { '--node-accent': 'colors.purple.500' },
      /* `people`, matching `STEP_CATEGORIES` exactly. The two vocabularies have to be
         the same word or a step gets filed under one heading and drawn in another
         category's colour. */
      people: { '--node-accent': 'colors.status.warning' },
    },
  },
  defaultVariants: { tone: 'data' },
});

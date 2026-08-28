/**
 * The raw scale. Values, and nothing about where they are used.
 *
 * Nothing in the app reads these directly — `semantic-tokens.ts` gives them roles and
 * components ask for the role. A component reaching for `navy.700` is a component that
 * will be wrong in dark mode, because a raw token has one value in both.
 *
 * The two brand colours are `navy.700` and `flame.500` rather than entries of their own.
 * Chakra resolves a `colorPalette` by looking for `<palette>.50 … .950` plus the seven
 * semantic slots in `semantic-tokens.ts`, so a brand colour that is not a step on a
 * scale cannot be handed to `colorPalette="navy"` and would need every one of its states
 * hand-written at each call site.
 */
import { defineTokens } from '@chakra-ui/react';

/** BMS navy. `navy.700` is #02335D — the brand value; the rest are built around it. */
const navy = {
  50: { value: '#EDF4FA' },
  100: { value: '#D3E4F2' },
  200: { value: '#A7C8E4' },
  300: { value: '#74A7D2' },
  400: { value: '#4685BB' },
  500: { value: '#1F639C' },
  600: { value: '#0A4A7D' },
  700: { value: '#02335D' },
  800: { value: '#022847' },
  900: { value: '#011C33' },
  950: { value: '#011221' },
};

/**
 * AI orange. `flame.500` is #FD7100.
 *
 * Named for the scale rather than for the feature: it is the accent that marks agent
 * surfaces, and calling the token `ai` would make `ai.500` mean "the colour of AI",
 * which stops being true the first time it is wanted anywhere else. The *role* is
 * `brand.ai`, and that is what components ask for.
 */
const flame = {
  50: { value: '#FFF4EC' },
  100: { value: '#FFE3CE' },
  200: { value: '#FFC59D' },
  300: { value: '#FFA164' },
  400: { value: '#FE862F' },
  500: { value: '#FD7100' },
  600: { value: '#DC5D00' },
  700: { value: '#B04800' },
  800: { value: '#853600' },
  900: { value: '#5E2700' },
  950: { value: '#351600' },
};

export const tokens = defineTokens({
  colors: { navy, flame },

  sizes: {
    /** The organisation rail, showing labels. */
    sidebar: { value: '15rem' },
    /** The organisation rail, icons only. */
    sidebarRail: { value: '3.25rem' },
    /** The secondary list panel inside a tool — tables, automations, agents. */
    editorSidebar: { value: '15rem' },
    /** The right-hand configuration column. */
    inspector: { value: '21rem' },
    inspectorWide: { value: '25rem' },
  },

  /**
   * The two fixed rows of workspace chrome.
   *
   * Tokens rather than numbers in a layout file because three surfaces need to subtract
   * them from the viewport, and a fourth will.
   */
  spacing: {
    workspaceHeader: { value: '3.25rem' },
    workspaceNav: { value: '2.75rem' },
  },
});

/**
 * What the raw scale *means*. This is the file components read from.
 *
 * ## The four levels
 *
 * The complaint this design system exists to answer is that everything sat on one
 * visual plane. There are four, and they are separated by surface and border rather
 * than by shadow — a large shadow is what you reach for when the surfaces underneath do
 * not differ, and stacking them turns a dense operations UI into a pile of cards.
 *
 *   `bg`           the ground the app sits on              subtle grey
 *   `bg.panel`     a working surface                       white
 *   `border`       an interactive object on that surface   a line, `border.strong` on hover
 *   `bg.selected`  the one you have chosen                 navy tint
 *
 * ## Names that were already taken, and why there are no aliases
 *
 * Chakra's preset already defines `bg`, `fg`, `border` and their `.muted` / `.subtle` /
 * `.emphasized` variants, and about a hundred call sites use them. So the roles below
 * **re-point that vocabulary rather than shadowing it.** Specifically there is no
 * `bg.app` and no `fg.default`: the app's ground is what `html` paints, which Chakra
 * spells `bg`, and the default foreground is spelled `fg`. A second name for one role is
 * exactly the drift a design system exists to remove, so re-pointing `bg` — which had
 * precisely one call site, `AppMain` — was the smaller change and the honest one.
 *
 * Every role is defined for **both** colour modes. `color-mode.tsx` puts next-themes in
 * `attribute="class"`, and Chakra's `_dark` condition matches `.dark` and its
 * descendants — the same hook `globals.css` uses for scrollbars.
 */
import { defineSemanticTokens } from '@chakra-ui/react';

/**
 * One role, in both colour modes.
 *
 * ## Why this exists rather than `{ base, _dark }`
 *
 * `createSystem(defaultConfig, …)` **deep-merges** semantic tokens, and Chakra's own are
 * written `{ _light, _dark }`. Overriding one with `{ base, _dark }` therefore produces
 * `{ _light: <Chakra's>, _dark: <mine>, base: <mine> }` — and in light mode `_light` is
 * more specific than `base`, so Chakra's value wins and the override silently does
 * nothing. That is precisely how the app ground stayed white after `bg` had been
 * re-pointed at grey: no error, no warning, just the old colour.
 *
 * Emitting all three keys replaces both of Chakra's and keeps `base` as the answer for
 * the instant before next-themes has written a class on `<html>`.
 */
const mode = (light: string, dark: string) => ({
  value: { base: light, _light: light, _dark: dark },
});

export const semanticTokens = defineSemanticTokens({
  colors: {
    /**
     * The two brand roles.
     *
     * `brand.primary` is the app's emphasis. `brand.ai` marks agent surfaces and
     * nothing else — it is the one accent that carries meaning rather than weight, so
     * spending it on a generic "highlight" would make an ordinary control look like an
     * agent.
     *
     * Both lighten in dark mode. Navy at #02335D on a near-black ground reads as a
     * bruise rather than an emphasis, and the orange has the same contrast floor to
     * clear.
     */
    brand: {
      primary: mode('{colors.navy.700}', '{colors.navy.400}'),
      primaryFg: mode('white', '{colors.navy.950}'),
      primarySubtle: mode('{colors.navy.50}', '{colors.navy.900}'),
      ai: mode('{colors.flame.600}', '{colors.flame.400}'),
      aiFg: mode('white', '{colors.flame.950}'),
      aiSubtle: mode('{colors.flame.50}', '{colors.flame.950}'),
    },

    /**
     * Run, approval and agent states, as a single colour each.
     *
     * A companion to `colorPalette`, not a replacement: these are for the places that
     * need one status colour inline — a dot, a left border, a line of text — where
     * establishing a whole palette context would be ceremony. `StatusBadge` still uses
     * `colorPalette`, because a badge needs the full set.
     */
    status: {
      success: mode('{colors.green.600}', '{colors.green.400}'),
      warning: mode('{colors.orange.600}', '{colors.orange.400}'),
      error: mode('{colors.red.600}', '{colors.red.400}'),
      info: mode('{colors.blue.600}', '{colors.blue.400}'),
    },

    bg: {
      /** Level 1 — the ground. Painted on `html`, and by `AppMain`. */
      DEFAULT: mode('{colors.gray.100}', '{colors.gray.950}'),
      /** Level 2 — panels, rails, headers, the grid. Lighter than the ground in dark. */
      panel: mode('white', '{colors.gray.900}'),
      /** A recess *within* a panel: a table header, the canvas, a code block. */
      subtle: mode('{colors.gray.50}', '{colors.gray.950}'),
      muted: mode('{colors.gray.100}', '{colors.gray.800}'),
      /** Hover and pressed, for something that is not selected. */
      emphasized: mode('{colors.gray.200}', '{colors.gray.800}'),
      /** Level 4 — the row, tab, node or table you are currently on. */
      selected: mode('{colors.navy.50}', '{colors.navy.900}'),
    },

    fg: {
      /** Softened off pure black, which is harsh against a grey ground. */
      DEFAULT: mode('{colors.gray.900}', '{colors.gray.50}'),
      /** Secondary: descriptions, inactive nav, column headers. */
      muted: mode('{colors.gray.600}', '{colors.gray.400}'),
      /** Tertiary: hints, counts, ids — anything that must not compete. Darker than
          Chakra's gray.400, which fails contrast on white at small sizes. */
      subtle: mode('{colors.gray.500}', '{colors.gray.500}'),
      /** Text on a selected surface. */
      selected: mode('{colors.navy.800}', '{colors.navy.100}'),
    },

    border: {
      DEFAULT: mode('{colors.gray.200}', '{colors.gray.800}'),
      /** Level 3 — a hovered or focused object, and the edge of a floating panel. */
      strong: mode('{colors.gray.300}', '{colors.gray.700}'),
      /**
       * Chakra's own name for the same weight, kept pointing at the same value.
       * Existing call sites use it, and letting the two drift apart would give the
       * system three border weights where it has decided on two.
       */
      emphasized: mode('{colors.gray.300}', '{colors.gray.700}'),
      selected: mode('{colors.navy.600}', '{colors.navy.400}'),
    },

    /** The seven slots Chakra needs before `colorPalette="navy"` resolves. */
    navy: {
      solid: mode('{colors.navy.700}', '{colors.navy.500}'),
      contrast: mode('white', 'white'),
      fg: mode('{colors.navy.700}', '{colors.navy.300}'),
      muted: mode('{colors.navy.100}', '{colors.navy.900}'),
      subtle: mode('{colors.navy.50}', '{colors.navy.950}'),
      emphasized: mode('{colors.navy.200}', '{colors.navy.800}'),
      focusRing: mode('{colors.navy.600}', '{colors.navy.400}'),
    },

    /** The same, for the AI accent. */
    flame: {
      solid: mode('{colors.flame.500}', '{colors.flame.500}'),
      contrast: mode('white', 'white'),
      fg: mode('{colors.flame.700}', '{colors.flame.300}'),
      muted: mode('{colors.flame.100}', '{colors.flame.950}'),
      subtle: mode('{colors.flame.50}', '{colors.flame.950}'),
      emphasized: mode('{colors.flame.200}', '{colors.flame.900}'),
      focusRing: mode('{colors.flame.500}', '{colors.flame.400}'),
    },
  },
});

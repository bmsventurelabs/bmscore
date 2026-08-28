/**
 * The app's Chakra system.
 *
 * `createSystem(defaultConfig, …)` extends the stock preset rather than replacing it:
 * the grey scale, the typography, the breakpoints and every built-in component recipe
 * come from Chakra, and this file changes only what the product has an opinion about.
 * Starting from `defaultBaseConfig` instead would mean owning Button, Dialog, Table and
 * forty others, which is a design system nobody asked for.
 */
import { createSystem, defaultConfig, defineConfig } from '@chakra-ui/react';
import { tokens } from './tokens';
import { semanticTokens } from './semantic-tokens';
import { navigationItem, toolbarButton, workflowNode } from './recipes';
import { editorSurface, inspectorPanel } from './slot-recipes';

const config = defineConfig({
  theme: {
    tokens,
    semanticTokens,
    recipes: { navigationItem, toolbarButton, workflowNode },
    slotRecipes: { editorSurface, inspectorPanel },
  },
  globalCss: {
    /**
     * Navy becomes the app's default palette.
     *
     * Chakra's preset sets `colorPalette: gray` on `html`, and every component that does
     * not name a palette inherits it — buttons, checkboxes, sliders, focus rings, text
     * selection. Setting it here is what makes "primary" mean navy *once*, instead of
     * `colorPalette="navy"` appearing on several hundred elements and being forgotten on
     * the one that matters.
     *
     * Anything that names its own palette — `StatusBadge`, a red destructive button — is
     * unaffected, because an explicit value wins over the inherited one.
     */
    html: { colorPalette: 'navy' },
  },
});

export const system = createSystem(defaultConfig, config);

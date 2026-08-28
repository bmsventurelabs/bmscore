'use client';

import {
  createSlotRecipeContext,
  type HTMLChakraProps,
  type RecipeVariantProps,
} from '@chakra-ui/react';
import type { inspectorPanel } from '@/theme/slot-recipes';

/**
 * A docked configuration column.
 *
 *     <InspectorPanel.Root>
 *       <InspectorPanel.Header>Step</InspectorPanel.Header>
 *       <InspectorPanel.Body>
 *         <InspectorPanel.Section>
 *           <InspectorPanel.SectionTitle>Inputs</InspectorPanel.SectionTitle>
 *           …
 *         </InspectorPanel.Section>
 *       </InspectorPanel.Body>
 *     </InspectorPanel.Root>
 *
 * `side="start"` docks it to the left, which is what a step library is. `width="narrow"`
 * is the secondary list width rather than the configuration width — the same component
 * serves both because the difference between "the list of things" and "the settings for
 * one thing" is which side it is on and how wide, not what it is made of.
 *
 * `Section` owns its own divider, so a panel with four sections cannot end up with three
 * of them separated and one not.
 */
const { withProvider, withContext } = createSlotRecipeContext({ key: 'inspectorPanel' });

type PanelVariants = RecipeVariantProps<typeof inspectorPanel>;

export type InspectorPanelRootProps = HTMLChakraProps<'div', PanelVariants>;

/* Named parts, assembled by `export * as` in the barrel — see `editor-surface.tsx` for
   why an exported object literal breaks across the RSC boundary. */
export const Root = withProvider<HTMLDivElement, InspectorPanelRootProps>('div', 'root');
export const Header = withContext<HTMLDivElement, HTMLChakraProps<'div'>>('div', 'header');
export const Body = withContext<HTMLDivElement, HTMLChakraProps<'div'>>('div', 'body');
export const Section = withContext<HTMLDivElement, HTMLChakraProps<'div'>>('div', 'section');
export const SectionTitle = withContext<HTMLDivElement, HTMLChakraProps<'div'>>(
  'div',
  'sectionTitle',
);

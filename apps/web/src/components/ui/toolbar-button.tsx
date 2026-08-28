'use client';

import { chakra } from '@chakra-ui/react';
import { toolbarButton } from '@/theme/recipes';

/**
 * A control in an editor toolbar or header.
 *
 * Deliberately not `Button`. A toolbar is a row of eight or ten of these, and eight
 * default buttons is a wall — the row has to read as a row of affordances with one
 * commit action in it, which is what `emphasis="primary"` marks.
 *
 * Renders a real `<button>`, so it needs `type="button"` anywhere inside a form.
 */
export const ToolbarButton = chakra('button', toolbarButton);

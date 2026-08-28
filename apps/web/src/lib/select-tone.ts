/**
 * A stable colour for a single-select choice.
 *
 * ## Why this is derived rather than stored
 *
 * The backend has no colour on a choice. `single_select` options are a `string[]` in the
 * field's `options.choices` and nothing else, so there is nowhere for a person to say
 * "Critical is red" — and inventing that would be a schema change, which this work is
 * not. Every select value therefore rendered as the same grey chip, which is the one
 * thing a status column must not do: the whole reason it is a column is that you can see
 * the shape of the table without reading it.
 *
 * So the colour is a function of the text. Same choice, same colour, everywhere it
 * appears — cell, filter, picker — and across reloads and machines, because nothing is
 * stored or randomised.
 *
 * ## What it deliberately does not do
 *
 * It does not try to *understand* the word. Mapping "critical" to red and "done" to green
 * is tempting and wrong: it would work for English operations vocabulary and quietly fail
 * for a tenant whose statuses are in Afrikaans, or whose "Open" means a closed case. A
 * derived colour claims only "these are different", which is true. A semantic one would
 * claim "this is bad", which we cannot know.
 *
 * Callers wanting a *status* colour with meaning — a workflow run, an approval — want
 * `StatusBadge`, which is exhaustive over values the backend defines.
 */

/**
 * The palettes a choice can land on.
 *
 * Chosen to stay distinguishable from each other at chip size in both colour modes, and
 * to exclude grey — grey is what an *unset* value looks like, and a choice that happened
 * to hash onto it would read as empty.
 */
const TONES = [
  'blue',
  'green',
  'orange',
  'purple',
  'teal',
  'pink',
  'cyan',
  'red',
  'yellow',
] as const;

export type SelectTone = (typeof TONES)[number];

/**
 * FNV-1a, 32-bit.
 *
 * Any stable hash would do; this one is four lines and has no dependency. `>>> 0` after
 * the multiply keeps it in unsigned 32-bit range — without it the value goes through
 * JavaScript's float mantissa and stops being the same number on different inputs that
 * should differ.
 */
function hash(value: string): number {
  let result = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    result ^= value.charCodeAt(index);
    result = Math.imul(result, 0x01000193) >>> 0;
  }
  return result;
}

/**
 * The palette for one choice.
 *
 * Case- and space-insensitive, so "In Progress" and "in progress" — which a person will
 * reasonably regard as the same status typed twice — do not come out as two colours.
 */
export function toneForChoice(choice: string): SelectTone {
  const normalised = choice.trim().toLowerCase().replace(/\s+/g, ' ');
  if (normalised.length === 0) return 'blue';
  return TONES[hash(normalised) % TONES.length]!;
}

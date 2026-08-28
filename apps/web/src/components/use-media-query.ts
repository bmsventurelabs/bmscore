'use client';

import { useEffect, useState } from 'react';

/**
 * Whether a media query matches, answered after mount.
 *
 * ## Why a hook rather than responsive `display`
 *
 * Chakra's `display={{ base: 'none', md: 'flex' }}` is the right tool when both branches
 * are cheap and identical in structure — `responsive-shell.tsx` uses it, and says why: the
 * server does not know the viewport, so switching in CSS avoids a flash.
 *
 * It is the wrong tool when the two branches are *different components*. It renders both,
 * which means mounting a list twice and hiding one — and anything that queries the
 * document then finds two of everything. It is also invisible to jsdom, which does not
 * evaluate media queries in `getComputedStyle`, so a component built that way cannot be
 * tested at all.
 *
 * This renders one branch. The cost is that the first paint is always the wide one and a
 * narrow viewport corrects itself after mount; the server render is therefore stable and
 * matches what a desktop gets, which is the same trade `responsive-shell.tsx` makes when
 * it reads `localStorage` in an effect rather than during render.
 */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(false);

  useEffect(() => {
    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [query]);

  return matches;
}

/**
 * Narrower than Chakra's `md`, where a 15rem list stops leaving room for the tool beside
 * it. One constant so the three tools and the agent editor cannot disagree about where
 * "too narrow" is.
 */
export const BELOW_MD = '(max-width: 47.99em)';

/** Narrower than `lg`, below which two side-by-side editor panes stop being usable. */
export const BELOW_LG = '(max-width: 61.99em)';

'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Box } from '@chakra-ui/react';

/**
 * Tracks whether a scroll container has more content to its right.
 *
 * The table hides its horizontal scrollbar, so something else has to say that the
 * columns continue past the edge. A fade is that something — but a fade that is always
 * there says nothing, so this reports whether there is actually anywhere left to go and
 * the overlay follows it.
 *
 * Re-measured on scroll, on resize, and whenever the content changes: adding a field or
 * switching tables changes the table's width without either of the other two firing.
 */
export function useHorizontalOverflow<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [hasMore, setHasMore] = useState(false);
  const [scrollbarWidth, setScrollbarWidth] = useState(0);

  const measure = useCallback(() => {
    const node = ref.current;
    if (!node) return;
    // A pixel of slack: `scrollWidth` and `clientWidth` can differ by a subpixel at
    // fractional zoom levels, which would leave the fade permanently on.
    setHasMore(node.scrollLeft + node.clientWidth < node.scrollWidth - 1);
    // The gap between border box and content box is the vertical scrollbar. The fade
    // stops short of it so it never tints the bar it sits beside.
    setScrollbarWidth(node.offsetWidth - node.clientWidth);
  }, []);

  useEffect(() => {
    const node = ref.current;
    if (!node) return;

    measure();
    node.addEventListener('scroll', measure, { passive: true });

    const observer = new ResizeObserver(measure);
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);

    return () => {
      node.removeEventListener('scroll', measure);
      observer.disconnect();
    };
  }, [measure]);

  return { ref, hasMore, scrollbarWidth, measure };
}

/**
 * The fade itself. Absolutely positioned, so its parent needs `position: relative`.
 *
 * `pointerEvents: none` matters: it sits over the rightmost column, and a strip that
 * swallowed clicks would make those cells unusable.
 */
export function ScrollFade({ visible, inset = 0 }: { visible: boolean; inset?: number }) {
  return (
    <Box
      aria-hidden
      position="absolute"
      top={0}
      bottom={0}
      right={`${inset}px`}
      width="4rem"
      pointerEvents="none"
      opacity={visible ? 1 : 0}
      transition="opacity 0.15s ease"
      bgGradient="to-r"
      gradientFrom="transparent"
      gradientTo="bg"
    />
  );
}

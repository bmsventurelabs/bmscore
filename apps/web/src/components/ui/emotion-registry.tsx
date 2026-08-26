'use client';

/**
 * Flushes Emotion's styles into the streamed HTML at a stable point.
 *
 * Not optional here, despite Chakra's docs listing it as a Suspense-streaming
 * nicety. Without it, Emotion inserts its global <style> during render while
 * next-themes injects its colour-mode <script> at the same position, and the two
 * disagree about ordering between the server pass and hydration — React fails
 * hydration on every page and regenerates the tree on the client.
 * `useServerInsertedHTML` hands the styles to Next.js to place, so the order is
 * the same both times. Removing this brings the mismatch straight back.
 */
import createCache from '@emotion/cache';
import { CacheProvider } from '@emotion/react';
import { useServerInsertedHTML } from 'next/navigation';
import { useState } from 'react';

export function EmotionRegistry({ children }: { children: React.ReactNode }) {
  const [cache] = useState(() => {
    const emotionCache = createCache({ key: 'css' });
    // Tells Emotion to keep `inserted` populated so we can read it back below.
    emotionCache.compat = true;
    return emotionCache;
  });

  useServerInsertedHTML(() => (
    <style
      data-emotion={`${cache.key} ${Object.keys(cache.inserted).join(' ')}`}
      dangerouslySetInnerHTML={{ __html: Object.values(cache.inserted).join(' ') }}
    />
  ));

  return <CacheProvider value={cache}>{children}</CacheProvider>;
}

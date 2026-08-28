'use client';

import { useEffect } from 'react';
import { useTheme } from 'next-themes';

/**
 * Applies the theme stored on the person's profile to this browser.
 *
 * The problem it solves: `next-themes` keeps the choice in `localStorage`, which is one
 * browser on one machine. The projection keeps it on the account, which is the whole
 * point of Stage 1 having somewhere to put preferences — so signing in on a second
 * machine should look the way you left it, not the way that machine's `localStorage`
 * happens to be.
 *
 * Renders nothing, and lives in the app shell rather than the root layout: the root
 * layout also renders sign-in and registration, where there is no profile to read and
 * fetching one would be a request for a page that does not need it.
 *
 * The sync is deliberately **one-way and one-shot per change of the stored value**.
 * Toggling the theme locally must not be immediately overwritten by this effect, and
 * writing back from here would turn every page load into a `PATCH`. The appearance
 * control is what writes; this only catches a browser up.
 */
export function ThemeSync({ theme }: { theme: 'system' | 'light' | 'dark' | undefined }) {
  const { setTheme } = useTheme();

  useEffect(() => {
    if (!theme) return;
    setTheme(theme);
  }, [theme, setTheme]);

  return null;
}

'use client';

import { createContext, useContext, useMemo } from 'react';
import type { DisplayPreferences } from '@/lib/format';

/**
 * The signed-in person's locale, timezone and date format, available to any client
 * component that renders a time.
 *
 * A context rather than props because the components that need it are the leaves —
 * a table cell, a drawer's footer, a run's timestamp — and threading four levels of
 * `preferences` prop through a table's rendering path would be a change to every
 * component in between, none of which cares.
 *
 * Server Components do **not** use this. They already have the profile in hand from
 * `resolveProfile` and pass it straight to `formatInstant`; a context would be an
 * indirection to reach something they are holding.
 *
 * The default is an empty object, which every formatter reads as "use the runtime's own
 * locale and zone" — exactly the behaviour every call site had before preferences
 * existed. A component rendered outside the provider degrades rather than throwing.
 */
const DisplayPreferencesContext = createContext<DisplayPreferences>({});

export function DisplayPreferencesProvider({
  locale,
  timezone,
  dateFormat,
  children,
}: {
  locale: string | undefined;
  timezone: string | undefined;
  dateFormat: DisplayPreferences['date_format'];
  children: React.ReactNode;
}) {
  // Memoised on the three primitives rather than on an object built in the parent:
  // a fresh object each render would re-render every consumer on every parent render.
  const value = useMemo<DisplayPreferences>(
    () => ({ locale, timezone, date_format: dateFormat }),
    [locale, timezone, dateFormat],
  );

  return (
    <DisplayPreferencesContext.Provider value={value}>
      {children}
    </DisplayPreferencesContext.Provider>
  );
}

export function useDisplayPreferences(): DisplayPreferences {
  return useContext(DisplayPreferencesContext);
}

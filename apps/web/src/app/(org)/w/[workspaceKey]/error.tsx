'use client';

import { Button } from '@chakra-ui/react';
import { ErrorSurface } from '@/components/editor';

/**
 * A tool that threw.
 *
 * At the workspace level rather than per tool, because all three fail the same way — an
 * API that refused, a query the tenant database would not run — and three copies of this
 * would drift into three different tones of voice for one event.
 *
 * `error.message` is shown. In production Next.js replaces it with a generic string for
 * anything thrown on the server, so this leaks nothing a browser could not already see;
 * what it does do is make a development failure legible instead of a blank panel. The
 * `digest` is the thread back to the server log when the message has been redacted.
 *
 * `notFound()` does **not** land here — it renders `not-found.tsx` — so an unreachable
 * workspace still gets the deliberate 404 rather than a crash.
 */
export default function WorkspaceError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <ErrorSurface
      title="This could not be loaded"
      detail={error.message || 'The request failed before anything could be shown.'}
      action={
        <Button size="sm" variant="outline" onClick={reset}>
          Try again
        </Button>
      }
    />
  );
}

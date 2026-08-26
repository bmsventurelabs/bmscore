'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

/**
 * Re-renders the page every few seconds while the tenant is being provisioned.
 *
 * `router.refresh()` re-runs the server components and swaps in the new output
 * without losing client state — the Next.js analogue of SvelteKit's
 * `invalidateAll()`. Five seconds because Aurora takes minutes to come up; polling
 * faster would only add load for the same wait.
 *
 * Renders nothing. It exists so the page around it can stay a server component.
 */
export function ProvisioningPoller({ intervalMs = 5000 }: { intervalMs?: number }) {
  const router = useRouter();

  useEffect(() => {
    const timer = setInterval(() => router.refresh(), intervalMs);
    return () => clearInterval(timer);
  }, [router, intervalMs]);

  return null;
}

/**
 * Where the mocked `usePathname` reads from.
 *
 * A module of its own so `setup.ts` can mock `next/navigation` once for the whole
 * project while a test still steers it. `vi.mock` is hoisted to the top of the file it
 * is written in and applies only to that file, so a shared "mocks" module that called it
 * would silently do nothing — putting the calls in `setupFiles` is what makes them
 * global, and this holds the state they read.
 */
export const routeState = { pathname: '/' };

/** Puts the mocked router at `pathname` for the rest of the test. */
export function mockPathname(pathname: string) {
  routeState.pathname = pathname;
}

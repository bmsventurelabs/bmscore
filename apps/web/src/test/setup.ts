/**
 * Global setup for the `web` test project.
 *
 * Everything here is something every component test needs and none of them should
 * repeat: the DOM matchers, cleanup between tests, the browser APIs jsdom lacks, and the
 * two Next.js modules a component cannot render without.
 *
 * The mocks live here rather than in a shared module a test imports, because `vi.mock`
 * is hoisted to the top of the file it appears in and applies only to that file. In
 * `setupFiles` it applies to all of them. Each factory is `async` and pulls its
 * dependencies with `await import(…)`: a factory that closed over a top-level import
 * would be evaluated before that import initialised.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach, vi } from 'vitest';

// Testing Library only auto-cleans when it can detect the framework's globals, which are
// off here. Without this the second test in a file queries a document that still holds
// the first one's tree.
afterEach(() => {
  cleanup();
});

/**
 * `matchMedia`, which jsdom does not implement.
 *
 * Chakra's responsive machinery calls it on mount, so a component that renders fine in a
 * browser throws here without it. It reports "no match" for everything, which is the
 * mobile-first base case — the same thing the server renders.
 */
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }),
});

/** jsdom has no layout engine, so anything observing element size gets a stub. */
Object.defineProperty(window, 'ResizeObserver', {
  writable: true,
  value: class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
});

/**
 * The router.
 *
 * `notFound` and `redirect` throw, as the real ones do — a test that trips one should
 * fail loudly rather than render half a page.
 */
vi.mock('next/navigation', async () => {
  const { routeState } = await import('./route-state');
  return {
    usePathname: () => routeState.pathname,
    useRouter: () => ({
      push: vi.fn(),
      replace: vi.fn(),
      refresh: vi.fn(),
      back: vi.fn(),
      forward: vi.fn(),
      prefetch: vi.fn(),
    }),
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({}),
    notFound: () => {
      throw new Error('notFound()');
    },
    redirect: (url: string) => {
      throw new Error(`redirect(${url})`);
    },
  };
});

/**
 * `next/link`, as a plain anchor that really carries its `href`.
 *
 * That last part is the point. Every navigation assertion in this suite checks an
 * `href`, because the app's navigation is anchors on purpose — `WorkspaceNav` and
 * `SettingsTabs` are links rather than client-side tab state so that middle-click,
 * copy-link and the back button keep working. A mock that swallowed `href` would let
 * that regress without a single test turning red.
 */
vi.mock('next/link', async () => {
  const { createElement } = await import('react');
  return {
    default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) =>
      createElement('a', { href, ...rest }, children),
  };
});

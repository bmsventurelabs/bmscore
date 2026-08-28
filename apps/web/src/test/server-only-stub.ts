/**
 * Stands in for the `server-only` package under test.
 *
 * `server-only` exists to throw at build time if a module that must not reach the browser
 * is pulled into a client bundle. That guard is exactly right in the app and exactly
 * wrong here: a Client Component that imports a Server Action — `TableSidebar` importing
 * `createCollectionAction`, and most of the app's forms — has a legitimate import edge to
 * a `'use server'` file, which Next replaces with an RPC stub at build time. Vitest does
 * no such replacement, so it follows the edge into `lib/server/api.ts` and hits the
 * guard.
 *
 * Stubbing it lets those components render. It does **not** weaken the real check: the
 * alias is scoped to `vitest.config.ts`, so `next build` still fails on a genuine leak.
 * What a test must not do is *call* one of those actions and believe the result — the
 * module is loaded, not the server.
 */
export {};

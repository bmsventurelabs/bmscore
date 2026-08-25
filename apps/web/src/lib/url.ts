/**
 * URL helpers for organisation-scoped navigation.
 *
 * These exist because of a defect that took out two whole sections of the app:
 * a SvelteKit form action written as `action="?/create"` resolves relative to the
 * current URL and **replaces the entire query string**, so `?org=…` is gone by the
 * time the server action reads it. Seven forms across Workflows and Approvals were
 * dead in the browser for exactly this reason.
 *
 * `orgAction` makes the correct form greppable. The whole class of bug is now one
 * search away rather than something each author has to remember.
 */

/**
 * A form action that keeps the organisation.
 *
 * ```svelte
 * <form method="POST" action={orgAction('create', org)}>
 * ```
 *
 * Never write `action="?/create"` for an action that needs an organisation.
 */
export function orgAction(name: string, organisationId: string): string {
  return `?/${name}&org=${organisationId}`;
}

/**
 * Navigation that preserves the rest of the query string.
 *
 * Used by the record grid, where sort, filter, cursor and the open record all live
 * in the URL — which is what makes every view linkable and reload-safe. `org` is
 * always forced, so a caller cannot accidentally navigate out of the tenant it is
 * rendering.
 */
export function withParams(
  url: URL,
  changes: Record<string, string | null>,
  organisationId: string,
): string {
  const params = new URLSearchParams(url.searchParams);
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) params.delete(key);
    else params.set(key, value);
  }
  params.set('org', organisationId);
  return `${url.pathname}?${params.toString()}`;
}

/**
 * Where the organisation switcher should send you.
 *
 * Deliberately **drops** the rest of the URL rather than preserving it, which is the
 * opposite of `withParams` and worth explaining, because "keep the user where they
 * were" is the obvious-looking behaviour:
 *
 *   - The deep path is tenant-scoped. `/data/work_orders`, `/workflows/fault_triage`
 *     and `/runs/812` all name rows in *one* tenant's database; carrying them into
 *     another organisation produces a 404 at best.
 *   - So are the query parameters. `record` and `cursor` are row ids, and `f` is a
 *     field key — pointed at a different tenant they describe things that do not
 *     exist, or, worse, things that happen to exist and are not what the user meant.
 *
 * So the switcher truncates to the first path segment: `/data/work_orders` becomes
 * `/data`, `/runs/812` becomes `/runs`. You keep the section you were working in and
 * lose your place within it, which is the correct trade and the one every
 * multi-workspace product makes.
 */
export function orgSwitchHref(pathname: string, organisationId: string): string {
  const [, section] = pathname.split('/');
  const base = section ? `/${section}` : '/dashboard';
  return `${base}?org=${organisationId}`;
}

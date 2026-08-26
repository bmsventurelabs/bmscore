/**
 * Turning display names into keys.
 *
 * A **key** is not an identifier. It is stored and matched as a bind parameter and it
 * appears in API paths (`/collections/work_orders`, `/workspaces/operations`); it never
 * reaches SQL as an identifier, which is where `@bmscore/records`'s generated
 * `collection_<id>` names and their `assertSafeIdentifier` re-validation take over.
 * Slugifying is about readable URLs, not about safety.
 *
 * These live in `shared` rather than in `records` because keys are allocated by anything
 * that names a thing a person will see — collections and fields in `records`, workspaces
 * in `workspaces` — and `records` depends on `workspaces`, so the helpers cannot live
 * downstream of both. `@bmscore/records` re-exports them so existing imports still work.
 */

/**
 * Slugifies a display name into a stable, URL-safe key.
 *
 * Uniqueness is settled by the caller against existing keys — see {@link uniqueKey}.
 */
export function slugify(name: string): string {
  const slug = name
    .normalize('NFKD')
    // Strip combining marks so "Réf" and "Ref" slugify alike.
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);

  // Names made entirely of punctuation or non-Latin script slugify to nothing; they
  // still need a key, and the caller's uniqueness pass will number it.
  return slug.length > 0 ? slug : 'item';
}

/** Picks a key not already taken, appending `_2`, `_3`, … as needed. */
export function uniqueKey(desired: string, taken: ReadonlySet<string>): string {
  if (!taken.has(desired)) return desired;
  for (let suffix = 2; suffix < 1000; suffix++) {
    const candidate = `${desired}_${String(suffix)}`;
    if (!taken.has(candidate)) return candidate;
  }
  throw new Error(`Could not derive a unique key from "${desired}"`);
}

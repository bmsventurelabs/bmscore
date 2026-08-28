/**
 * The palette's workspace destinations, derived from the URL.
 *
 * ## Why derived rather than passed in
 *
 * There is exactly one `CommandPalette` in the app, mounted by the organisation layout,
 * because two of them would both bind Cmd-K and fight over it. The workspace layout is a
 * *descendant* of that layout, so it cannot hand the palette anything — React context
 * flows down, and the palette is the palette's ancestor's sibling.
 *
 * The alternative was a registration context: a provider above the palette, a registrar
 * below it, and a mount/unmount lifecycle to keep the two in sync. That is a lot of
 * machinery to learn a fact the address bar already states. The workspace key is in the
 * path — it is the only place it has ever been — so the palette reads it from there.
 *
 * The one thing this cannot know is the workspace's *name*, so the labels are plain
 * ("Data", not "Field Operations · Data"). That is no loss: these entries only exist
 * while you are already inside that workspace.
 */

export interface WorkspaceRoute {
  workspaceKey: string;
  /** The tool segment, when the path names one — `data`, `automations`, `ai`, `trash`. */
  tool: string | null;
}

/**
 * Reads `/w/<key>/<tool>/…`, or `null` anywhere else in the app.
 *
 * The key is decoded because it arrives percent-encoded and every consumer wants the
 * real value; anything building a URL back out of it must re-encode.
 */
export function parseWorkspaceRoute(pathname: string): WorkspaceRoute | null {
  const segments = pathname.split('/').filter(Boolean);
  if (segments.length < 2 || segments[0] !== 'w') return null;

  let workspaceKey: string;
  try {
    workspaceKey = decodeURIComponent(segments[1]!);
  } catch {
    // A malformed escape is not a workspace; it is a URL somebody typed badly.
    return null;
  }
  if (workspaceKey.length === 0) return null;

  return { workspaceKey, tool: segments[2] ?? null };
}

/** The tools, in the order `WorkspaceNav` shows them, plus Trash from the overflow. */
const TOOLS = [
  { label: 'Data', segment: 'data', keywords: 'tables records collections' },
  { label: 'Automations', segment: 'automations', keywords: 'workflows steps runs' },
  { label: 'AI', segment: 'ai', keywords: 'agents chat assistant' },
  { label: 'Trash', segment: 'trash', keywords: 'deleted restore' },
] as const;

/** What the palette should offer in addition to the organisation's own destinations. */
export function workspaceCommandTargets(
  pathname: string,
): { id: string; label: string; group: string; href: string; keywords: string }[] {
  const route = parseWorkspaceRoute(pathname);
  if (!route) return [];

  const base = `/w/${encodeURIComponent(route.workspaceKey)}`;
  return TOOLS.map((tool) => ({
    id: `workspace:${tool.segment}`,
    label: tool.label,
    group: 'This workspace',
    href: `${base}/${tool.segment}`,
    keywords: tool.keywords,
  }));
}

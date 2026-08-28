import { describe, expect, it } from 'vitest';
import { parseWorkspaceRoute, workspaceCommandTargets } from './command-targets';

describe('parseWorkspaceRoute', () => {
  it('reads the key and tool out of a workspace path', () => {
    expect(parseWorkspaceRoute('/w/field-ops/data')).toEqual({
      workspaceKey: 'field-ops',
      tool: 'data',
    });
  });

  it('reads the key with no tool', () => {
    expect(parseWorkspaceRoute('/w/field-ops')).toEqual({ workspaceKey: 'field-ops', tool: null });
  });

  it('ignores anything below the tool', () => {
    expect(parseWorkspaceRoute('/w/field-ops/data/customers')?.tool).toBe('data');
  });

  it('decodes a percent-encoded key', () => {
    expect(parseWorkspaceRoute('/w/field%20ops/ai')?.workspaceKey).toBe('field ops');
  });

  // A malformed escape is a URL somebody typed badly, not a workspace. Letting
  // `decodeURIComponent` throw here would take the whole palette down with it.
  it('returns null for a malformed escape rather than throwing', () => {
    expect(parseWorkspaceRoute('/w/%E0%A4%A/data')).toBeNull();
  });

  it.each(['/home', '/workspaces', '/settings/sharing', '/', '/w', '/w/'])(
    'returns null outside a workspace: %s',
    (pathname) => {
      expect(parseWorkspaceRoute(pathname)).toBeNull();
    },
  );
});

describe('workspaceCommandTargets', () => {
  it('offers nothing at organisation level', () => {
    expect(workspaceCommandTargets('/home')).toEqual([]);
  });

  it('offers the three tools and Trash inside a workspace', () => {
    const labels = workspaceCommandTargets('/w/field-ops/data').map((t) => t.label);
    expect(labels).toEqual(['Data', 'Automations', 'AI', 'Trash']);
  });

  // The key is decoded on the way in, so it has to be re-encoded on the way out or the
  // palette navigates to a path the router cannot match.
  it('re-encodes the key in the hrefs it builds', () => {
    const targets = workspaceCommandTargets('/w/field%20ops/ai');
    expect(targets[0]!.href).toBe('/w/field%20ops/data');
  });
});

import { describe, expect, it } from 'vitest';
import { publishState } from './publish-state';

describe('publishState', () => {
  it('says nothing is published when nothing is', () => {
    expect(publishState({ publishedVersion: null })).toMatchObject({
      label: 'Not published',
      tone: 'unpublished',
    });
  });

  it('mentions a saved draft on something never published', () => {
    expect(publishState({ publishedVersion: null, latestVersion: 2 }).detail).toBe(
      'Draft v2 saved',
    );
  });

  it('names the running version when the editor matches it', () => {
    expect(publishState({ publishedVersion: 2, latestVersion: 2 })).toMatchObject({
      label: 'Published v2',
      tone: 'published',
      detail: null,
    });
  });

  /*
    The case the old chips could not express. `live v2` plus `draft ahead` left it unclear
    whether the editor was showing v2 or v3 — the detail line now says both, in the order
    the person cares about.
  */
  it('distinguishes a saved draft ahead of what is running', () => {
    expect(publishState({ publishedVersion: 2, latestVersion: 3 })).toMatchObject({
      label: 'Draft changes',
      tone: 'draft',
      detail: 'Draft v3 saved · v2 is running',
    });
  });

  it('outranks everything with unsaved edits, and says what is still running', () => {
    expect(publishState({ publishedVersion: 2, latestVersion: 3, dirty: true })).toMatchObject({
      label: 'Unsaved changes',
      detail: 'v2 is still running',
    });
  });

  /*
    Checked before everything else. A disabled automation with a published version is not
    running, and "Published v2" on something that will never fire is the most expensive
    way this chip can be wrong.
  */
  it('reports disabled ahead of any version state', () => {
    expect(
      publishState({ publishedVersion: 2, latestVersion: 3, dirty: true, isEnabled: false }),
    ).toMatchObject({ label: 'Disabled', detail: 'v2 will not run' });
  });

  it('treats a missing latest version as no draft ahead', () => {
    expect(publishState({ publishedVersion: 4 }).label).toBe('Published v4');
  });
});

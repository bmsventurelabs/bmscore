/**
 * What state a versioned thing is in — an automation, or an agent.
 *
 * ## The ambiguity this exists to remove
 *
 * Both editors showed a row of chips that read, in various combinations,
 * `live v2` · `unsaved` · `draft ahead`. Each is true on its own, and together they never
 * answer the question somebody actually has in front of a Publish button: **is what I am
 * looking at what is running?** "live v2" says a version is live; it does not say whether
 * the instructions on screen are that version, a saved draft ahead of it, or an unsaved
 * edit that exists only in this tab.
 *
 * So there is one state at a time, and it names the *editor's* relationship to what is
 * running rather than listing facts about the record. The version numbers move into the
 * detail line, where they belong — they matter when publishing, not when orienting.
 *
 * A pure function so both editors and both list panels agree, and so the ladder can be
 * tested without rendering anything. The order of the checks is the whole logic: unsaved
 * work outranks an unpublished draft, which outranks being published, because that is the
 * order in which they surprise you.
 */

export type PublishTone = 'published' | 'draft' | 'unpublished' | 'disabled';

export interface PublishState {
  /** The chip's text. One state, never a combination. */
  label: string;
  tone: PublishTone;
  /** The version numbers, for a title attribute or a line under the chip. */
  detail: string | null;
}

export interface PublishInput {
  /** The version currently running, or `null` if nothing has ever been published. */
  publishedVersion: number | null;
  /** The newest *saved* version, which may be ahead of the published one. */
  latestVersion?: number | null;
  /** Edits in this tab that have not been saved. */
  dirty?: boolean;
  /**
   * Whether the thing is switched on at all.
   *
   * Checked first: a disabled automation with a published version is not running, and
   * showing "Published" for something that will never fire is the most expensive kind of
   * wrong this chip can be.
   */
  isEnabled?: boolean;
}

export function publishState({
  publishedVersion,
  latestVersion = null,
  dirty = false,
  isEnabled = true,
}: PublishInput): PublishState {
  if (!isEnabled) {
    return {
      label: 'Disabled',
      tone: 'disabled',
      detail: publishedVersion ? `v${publishedVersion} will not run` : null,
    };
  }

  if (dirty) {
    return {
      label: 'Unsaved changes',
      tone: 'draft',
      detail: publishedVersion ? `v${publishedVersion} is still running` : 'Nothing published yet',
    };
  }

  if (publishedVersion === null) {
    return {
      label: 'Not published',
      tone: 'unpublished',
      detail: latestVersion ? `Draft v${latestVersion} saved` : null,
    };
  }

  if (latestVersion !== null && latestVersion > publishedVersion) {
    return {
      label: 'Draft changes',
      tone: 'draft',
      detail: `Draft v${latestVersion} saved · v${publishedVersion} is running`,
    };
  }

  return {
    label: `Published v${publishedVersion}`,
    tone: 'published',
    detail: null,
  };
}

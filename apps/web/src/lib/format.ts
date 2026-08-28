/**
 * Rendering dates and times the way a person asked for them.
 *
 * ## The trap this file exists to avoid
 *
 * `decisions.md` §3 records that node-postgres parses a PostgreSQL `DATE` at **local
 * midnight**, so `2025-03-01` read back west of UTC becomes 28 February. The fix was to
 * cast `DATE` columns to text in SQL, which is why a `date` field arrives here as the
 * string `2025-03-01` and not as an instant.
 *
 * A per-user timezone puts that trap back, one layer up. `new Date('2025-03-01')` parses
 * as UTC midnight; formatting that in `America/New_York` renders 28 February again — the
 * same bug, in the browser, reintroduced by the very feature that was supposed to make
 * dates read correctly for everyone.
 *
 * So the two are formatted by different functions, and the split is the whole design:
 *
 *   **A calendar date has no timezone.** `formatCalendarDate` never constructs a `Date`.
 *   It splits the string on `-` and rearranges the parts. A birthday is the same day in
 *   Johannesburg and in Vancouver.
 *
 *   **An instant does.** `formatInstant` is the only function here that uses
 *   `Intl.DateTimeFormat` with a `timeZone`, and it is only ever given an ISO timestamp
 *   — a `datetime` field, a `created_at`, a run's `started_at`.
 *
 * Passing a `YYYY-MM-DD` to `formatInstant` is the mistake this file is organised to
 * make hard to write. The types do not stop it, so the names do.
 *
 * ## Why the fallbacks are explicit
 *
 * Every function here is **deterministic given its arguments**, and that is a
 * requirement rather than a nicety. These run in components that Next.js renders on the
 * server *and* hydrates in the browser, and `Intl` with no locale uses whatever the
 * running environment happens to be — Node's on one side, the viewer's on the other.
 * The two disagree, React reports a hydration mismatch, and the tree is thrown away and
 * re-rendered. It surfaced exactly that way: "2 Mar 2026, 00:30" from the server against
 * "Mar 2, 2026, 12:30 AM" from the browser.
 *
 * So an absent preference means a **named** default — `en-GB` and `UTC` — not "ask the
 * environment". That is also the more honest answer: the platform genuinely does not
 * know a viewer's timezone until they tell it, and quietly guessing from the browser
 * would make the setting look decorative while producing a different answer per device.
 */

export interface DisplayPreferences {
  locale?: string | undefined;
  timezone?: string | undefined;
  date_format?: 'iso' | 'day_first' | 'month_first' | undefined;
}

/**
 * What an unset preference means.
 *
 * Named constants rather than `undefined` passed to `Intl`, because `undefined` there
 * means "use the environment", and the environment differs between the server render
 * and the browser one — see the note above.
 */
export const DEFAULT_LOCALE = 'en-GB';
export const DEFAULT_TIMEZONE = 'UTC';

/** The formats offered, and what each looks like, for the settings picker. */
export const DATE_FORMAT_OPTIONS = [
  { value: 'iso', label: 'ISO', example: '2026-08-28' },
  { value: 'day_first', label: 'Day first', example: '28/08/2026' },
  { value: 'month_first', label: 'Month first', example: '08/28/2026' },
] as const;

const CALENDAR_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * A calendar date, rearranged. Never parsed, never shifted.
 *
 * Anything that is not exactly `YYYY-MM-DD` is returned unchanged rather than coerced:
 * a value that reached here in another shape is a bug somewhere upstream, and rendering
 * it verbatim makes that visible instead of turning it into a plausible wrong date.
 */
export function formatCalendarDate(value: string, preferences: DisplayPreferences = {}): string {
  const match = CALENDAR_DATE.exec(value.trim());
  if (!match) return value;

  const [, year, month, day] = match as unknown as [string, string, string, string];

  switch (preferences.date_format ?? 'iso') {
    case 'day_first':
      return `${day}/${month}/${year}`;
    case 'month_first':
      return `${month}/${day}/${year}`;
    default:
      return `${year}-${month}-${day}`;
  }
}

/**
 * An instant, in the person's zone and locale.
 *
 * Falls back to `en-GB`/`UTC` rather than to the runtime's own — see the note at the
 * top of this file. The same input renders the same string on the server and in the
 * browser, which is what stops a hydration mismatch.
 *
 * Never throws. `Intl` rejects an unknown timezone or a malformed locale with a
 * `RangeError`, and a stored preference is a string somebody could have written by hand;
 * a settings value should not be able to blank a page. The fallback is the *default*
 * formatting rather than the raw value, so one bad preference does not make timestamps
 * look like a different kind of thing.
 */
export function formatInstant(
  iso: string | null | undefined,
  preferences: DisplayPreferences = {},
  options: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' },
): string {
  if (!iso) return '—';

  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return String(iso);

  try {
    return new Intl.DateTimeFormat(preferences.locale || DEFAULT_LOCALE, {
      ...options,
      timeZone: preferences.timezone || DEFAULT_TIMEZONE,
    }).format(parsed);
  } catch {
    return new Intl.DateTimeFormat(DEFAULT_LOCALE, {
      ...options,
      timeZone: DEFAULT_TIMEZONE,
    }).format(parsed);
  }
}

/** The date part of an instant — for a column that has no room for a time. */
export function formatInstantDate(
  iso: string | null | undefined,
  preferences: DisplayPreferences = {},
): string {
  return formatInstant(iso, preferences, { dateStyle: 'medium' });
}

/**
 * The zones offered in settings.
 *
 * `Intl.supportedValuesOf('timeZone')` where the runtime has it — Node 24 and every
 * current browser do — and a short list otherwise. Enumerating the real set matters
 * more than it looks: a platform whose only offered zones are the ones somebody thought
 * of is a platform that cannot be used correctly from anywhere else.
 */
export function availableTimezones(): string[] {
  try {
    const supported = (
      Intl as unknown as { supportedValuesOf?: (key: string) => string[] }
    ).supportedValuesOf?.('timeZone');
    if (supported && supported.length > 0) return supported;
  } catch {
    // Falls through to the short list.
  }
  return ['UTC', 'Africa/Johannesburg', 'Europe/London', 'America/New_York', 'Asia/Singapore'];
}

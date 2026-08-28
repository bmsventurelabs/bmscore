/**
 * The one thing in `apps/web` that is a correctness trap rather than a preference.
 *
 * `decisions.md` §3: node-postgres parses a PostgreSQL `DATE` at local midnight, so
 * `DATE` columns are cast to text in SQL and arrive as `YYYY-MM-DD`. A per-user
 * timezone puts that trap straight back one layer up — `new Date('2026-03-01')` is UTC
 * midnight, and formatting *that* in a western zone renders 28 February.
 *
 * So the property worth pinning is not "dates format nicely". It is: **a calendar date
 * never moves, whatever timezone is set, and an instant always does.** Everything below
 * is one of those two halves.
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOCALE,
  DEFAULT_TIMEZONE,
  availableTimezones,
  formatCalendarDate,
  formatInstant,
} from './format';

describe('formatCalendarDate', () => {
  it('never shifts the day, in any timezone', () => {
    // The bug this exists to prevent, stated as a test: Vancouver is UTC-8, so parsing
    // `2026-03-01` as an instant and formatting it there yields 28 February.
    for (const timezone of ['UTC', 'America/Vancouver', 'Pacific/Kiritimati', 'Asia/Tokyo']) {
      expect(formatCalendarDate('2026-03-01', { timezone })).toBe('2026-03-01');
      expect(formatCalendarDate('2026-03-01', { timezone, date_format: 'day_first' })).toBe(
        '01/03/2026',
      );
    }
  });

  it('rearranges the parts rather than reinterpreting them', () => {
    expect(formatCalendarDate('2026-03-01', { date_format: 'iso' })).toBe('2026-03-01');
    expect(formatCalendarDate('2026-03-01', { date_format: 'day_first' })).toBe('01/03/2026');
    expect(formatCalendarDate('2026-03-01', { date_format: 'month_first' })).toBe('03/01/2026');
  });

  it('defaults to ISO when nothing is chosen', () => {
    expect(formatCalendarDate('2026-03-01')).toBe('2026-03-01');
  });

  it('returns anything that is not a calendar date unchanged', () => {
    // Coercing here would turn an upstream bug into a plausible wrong date, which is
    // strictly worse than showing the odd value that actually arrived.
    expect(formatCalendarDate('2026-03-01T00:00:00Z')).toBe('2026-03-01T00:00:00Z');
    expect(formatCalendarDate('not a date')).toBe('not a date');
    expect(formatCalendarDate('')).toBe('');
  });
});

describe('formatInstant', () => {
  it('does move with the timezone — the half that has one', () => {
    // 22:30 UTC is the next day in Tokyo and the same evening in London. An instant is
    // a moment, and which day it falls on genuinely depends on where you are.
    const iso = '2026-03-01T22:30:00.000Z';
    const tokyo = formatInstant(iso, { locale: 'en-GB', timezone: 'Asia/Tokyo' });
    const london = formatInstant(iso, { locale: 'en-GB', timezone: 'Europe/London' });

    expect(tokyo).not.toBe(london);
    expect(tokyo).toContain('2 Mar');
    expect(london).toContain('1 Mar');
  });

  it('is deterministic with no preferences at all', () => {
    // The property that stops a hydration mismatch. `Intl` with no locale asks the
    // *environment* — Node on the server, the viewer's browser on the client — and the
    // two disagree, so React throws the tree away and re-renders. Naming the fallbacks
    // is what makes both sides produce the same string.
    const iso = '2026-03-01T22:30:00.000Z';
    expect(formatInstant(iso)).toBe(
      formatInstant(iso, { locale: DEFAULT_LOCALE, timezone: DEFAULT_TIMEZONE }),
    );
    // And explicitly: the default is UTC, not the machine this test runs on.
    expect(formatInstant(iso)).toContain('22:30');
  });

  it('renders an em dash for nothing, rather than "Invalid Date"', () => {
    expect(formatInstant(null)).toBe('—');
    expect(formatInstant(undefined)).toBe('—');
  });

  it('returns the input unchanged when it is not a date at all', () => {
    expect(formatInstant('nonsense')).toBe('nonsense');
  });

  it('survives a stored preference that Intl rejects, and stays deterministic', () => {
    // These are strings a person could have written by hand into a settings field, and
    // Intl answers a bad one with a RangeError. A settings value must not be able to
    // blank a page — and the recovery must not reintroduce the environment-dependent
    // formatting the defaults exist to avoid.
    const iso = '2026-03-01T22:30:00.000Z';
    expect(formatInstant(iso, { timezone: 'Mars/Olympus_Mons' })).toBe(formatInstant(iso));
    expect(formatInstant(iso, { locale: '!!!' })).toBe(formatInstant(iso));
  });
});

describe('availableTimezones', () => {
  it('offers the runtime’s real zone list, not a hand-written shortlist', () => {
    const zones = availableTimezones();
    // Node 24 has Intl.supportedValuesOf, so this should be the full IANA set. A
    // platform whose only offered zones are the ones somebody thought of cannot be
    // used correctly from anywhere else.
    expect(zones.length).toBeGreaterThan(100);
    expect(zones).toContain('Africa/Johannesburg');
    expect(zones).toContain('America/New_York');
  });
});

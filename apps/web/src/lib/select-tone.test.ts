import { describe, expect, it } from 'vitest';
import { toneForChoice } from './select-tone';

describe('toneForChoice', () => {
  it('is stable for the same choice', () => {
    expect(toneForChoice('Critical')).toBe(toneForChoice('Critical'));
  });

  /*
    The point of the whole function: a status column has to be readable at a glance, which
    needs different statuses to look different. Not a guarantee for any *particular* pair
    — nine tones over arbitrary strings will collide — but a realistic set should spread.
  */
  it('spreads a realistic set of statuses across several tones', () => {
    const statuses = ['Minor', 'Moderate', 'Major', 'Critical', 'Resolved', 'On hold'];
    const tones = new Set(statuses.map(toneForChoice));
    expect(tones.size).toBeGreaterThanOrEqual(4);
  });

  it('treats case and spacing differences as the same choice', () => {
    expect(toneForChoice('In Progress')).toBe(toneForChoice('in   progress'));
    expect(toneForChoice(' Done ')).toBe(toneForChoice('done'));
  });

  // Grey is what an unset cell looks like, so a choice must never land on it.
  it('never returns grey', () => {
    const samples = Array.from({ length: 200 }, (_, i) => `choice-${i}`);
    expect(samples.map(toneForChoice)).not.toContain('gray');
  });

  it('has an answer for an empty choice rather than throwing', () => {
    expect(toneForChoice('')).toBe('blue');
    expect(toneForChoice('   ')).toBe('blue');
  });
});

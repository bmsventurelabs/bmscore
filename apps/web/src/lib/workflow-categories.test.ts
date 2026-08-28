import { describe, expect, it } from 'vitest';
import {
  STEP_CATEGORIES,
  STEP_CATEGORY_OF,
  STEP_TYPES,
  stepTypesIn,
  type StepCategory,
} from './workflow';

describe('step categories', () => {
  /*
    The canvas colours a node by its category and the add menu groups by it, so a step
    type with no category would be drawn with the default accent and filed nowhere —
    visible as a bug in the product rather than in this table.
  */
  it('gives every step type a category', () => {
    for (const type of STEP_TYPES) {
      expect(STEP_CATEGORY_OF[type]).toBeDefined();
    }
  });

  it('files every step type under exactly one category', () => {
    const grouped = STEP_CATEGORIES.flatMap((category) => stepTypesIn(category));
    expect([...grouped].sort()).toEqual([...STEP_TYPES].sort());
    expect(new Set(grouped).size).toBe(STEP_TYPES.length);
  });

  it('leaves no category empty, so the add menu has no empty group', () => {
    for (const category of STEP_CATEGORIES) {
      expect(stepTypesIn(category).length).toBeGreaterThan(0);
    }
  });

  /*
    Both pause the run; only one of them is waiting for a human. Getting this pair the
    wrong way round is the mistake the category split exists to prevent.
  */
  it.each([
    ['approval.request', 'people'],
    ['wait.record', 'logic'],
    ['agent.run', 'ai'],
    ['record.update', 'data'],
  ] as const)('files %s under %s', (type, category: StepCategory) => {
    expect(STEP_CATEGORY_OF[type]).toBe(category);
  });
});

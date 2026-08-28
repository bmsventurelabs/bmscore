/**
 * Erasure: the pseudonym, and the plan's honesty about what survives.
 *
 * The property that matters most is the one that looks like an omission — the audit
 * trail is *retained*, pseudonymised. A test that asserted "everything is deleted" would
 * pass a naive implementation and fail the correct one.
 */
import { describe, expect, it } from 'vitest';
import { erasedActorId, planErasure } from '../src/erasure.js';

describe('erasedActorId', () => {
  it('is stable within a tenant, so a sequence still reads as one actor', () => {
    expect(erasedActorId('user-1', 'tnt_a')).toBe(erasedActorId('user-1', 'tnt_a'));
  });

  it('differs across tenants, so two logs cannot be correlated', () => {
    // Without the per-tenant salt, the same pseudonym in two organisations' audit logs
    // re-identifies somebody across the boundary the platform exists to keep.
    expect(erasedActorId('user-1', 'tnt_a')).not.toBe(erasedActorId('user-1', 'tnt_b'));
  });

  it('does not contain the user id', () => {
    expect(erasedActorId('user-1', 'tnt_a')).not.toContain('user-1');
  });

  it('is marked, so a reader can tell it apart from an id they do not recognise', () => {
    expect(erasedActorId('user-1', 'tnt_a')).toMatch(/^erased:/);
  });
});

describe('planErasure', () => {
  it('covers every organisation the person belonged to', () => {
    const plan = planErasure({ userId: 'user-1', organisationIds: ['org-a', 'org-b'] });

    for (const organisationId of ['org-a', 'org-b']) {
      expect(plan.steps.some((step) => step.target === organisationId)).toBe(true);
    }
  });

  it('deletes the credential and the projection', () => {
    const plan = planErasure({ userId: 'user-1', organisationIds: [] });

    expect(plan.steps.some((s) => s.target === 'cognito' && s.action === 'delete')).toBe(true);
    expect(
      plan.steps.some((s) => s.target === 'control-plane' && s.action === 'delete'),
    ).toBe(true);
  });

  it('pseudonymises the audit trail rather than deleting it, and says why', () => {
    // The one place erasure genuinely conflicts with something else the platform must
    // do. Deleting these rows would destroy the record that proves what happened to
    // other people's data — including for the next person who asks.
    const plan = planErasure({ userId: 'user-1', organisationIds: ['org-a'] });

    const audit = plan.steps.find((step) => step.what.includes('audit_events'));
    expect(audit?.action).toBe('pseudonymise');
    expect(audit?.note).toContain('compliance');
  });

  it('reports what will remain, with a reason for each', () => {
    // A person exercising this right is owed an honest account of what is left, and an
    // operator needs it before they start.
    const plan = planErasure({ userId: 'user-1', organisationIds: ['org-a'] });

    expect(plan.retained.length).toBeGreaterThan(0);
    for (const entry of plan.retained) {
      expect(entry.reason.length).toBeGreaterThan(20);
    }
  });
});

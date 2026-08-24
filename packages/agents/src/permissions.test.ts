/**
 * These cover the launch-blocking rule at plan.md line 2087 — "Agent cannot access
 * collections outside permission grants" — at the level where it is decided.
 *
 * `PermissionSet` is deliberately the unit under test rather than the tools that call
 * it: it is the only thing that answers the question, so a test here cannot be made to
 * pass by a tool that happens to check something else.
 */
import { describe, expect, it } from 'vitest';
import { ForbiddenError } from '@bmscore/shared';
import { PermissionSet, type CollectionGrant } from './permissions.js';

function grant(overrides: Partial<CollectionGrant> & { collectionKey: string }): CollectionGrant {
  return {
    collectionId: 1,
    canRead: false,
    canCreate: false,
    canUpdate: false,
    canDelete: false,
    ...overrides,
  };
}

describe('PermissionSet', () => {
  /** The Phase 3 acceptance grant from plan.md lines 2392-2397. */
  const maintenance = new PermissionSet([
    grant({ collectionId: 1, collectionKey: 'work_orders', canRead: true, canUpdate: true }),
    grant({ collectionId: 2, collectionKey: 'assets', canRead: true }),
    grant({ collectionId: 3, collectionKey: 'technicians', canRead: true }),
  ]);

  it('allows exactly what was granted', () => {
    expect(maintenance.can('work_orders', 'read')).toBe(true);
    expect(maintenance.can('work_orders', 'update')).toBe(true);
    expect(maintenance.can('assets', 'read')).toBe(true);
    expect(maintenance.can('technicians', 'read')).toBe(true);
  });

  it('refuses an action on a granted collection that was not granted', () => {
    // Read/update on Work Orders was granted; create and delete were not.
    expect(maintenance.can('work_orders', 'create')).toBe(false);
    expect(maintenance.can('work_orders', 'delete')).toBe(false);
    // Assets is read-only.
    expect(maintenance.can('assets', 'update')).toBe(false);
  });

  /**
   * Deny by default. This is the property that makes adding a collection to a tenant
   * safe: a new collection cannot silently widen an existing agent's reach.
   */
  it('refuses a collection with no grant row at all', () => {
    for (const action of ['read', 'create', 'update', 'delete'] as const) {
      expect(maintenance.can('payroll', action)).toBe(false);
    }
  });

  it('refuses a collection whose grant row exists but is entirely false', () => {
    const set = new PermissionSet([grant({ collectionKey: 'payroll' })]);
    expect(set.can('payroll', 'read')).toBe(false);
  });

  it('throws ForbiddenError rather than returning false, so a caller cannot ignore it', () => {
    expect(() => maintenance.assertCan('payroll', 'read')).toThrow(ForbiddenError);
    expect(() => maintenance.assertCan('work_orders', 'delete')).toThrow(ForbiddenError);
    expect(() => maintenance.assertCan('work_orders', 'read')).not.toThrow();
  });

  it('names the collection and action it refused', () => {
    // plan.md line 2401 requires an ungranted attempt to fail visibly. The model needs
    // to be able to tell the user what it could not do rather than invent a reason.
    expect(() => maintenance.assertCan('payroll', 'create')).toThrow(/create.*payroll/);
  });

  it('lists only readable collections', () => {
    const set = new PermissionSet([
      grant({ collectionKey: 'work_orders', canRead: true }),
      // Write-only with no read: it must not appear in the agent's view of the world.
      grant({ collectionKey: 'audit_log', canCreate: true }),
    ]);
    expect(set.readableCollections()).toEqual(['work_orders']);
  });

  it('treats an empty grant set as reaching nothing', () => {
    const set = new PermissionSet([]);
    expect(set.readableCollections()).toEqual([]);
    expect(set.can('anything', 'read')).toBe(false);
  });
});

/**
 * The second grant axis (plan.md §28, migration 0005).
 *
 * A workflow writes wherever its own steps reach, so "the workflow is enabled" is not a
 * permission — gating on it alone would let a read-only agent launder a write by
 * starting one. This axis is what closes that, and it had no test of its own.
 */
describe('workflow grants', () => {
  const readOnly = new PermissionSet(
    [grant({ collectionKey: 'work_orders', canRead: true })],
    [
      { workflowId: 1, workflowKey: 'escalate_fault', canStart: true },
      // Present but withheld: a row exists, and it still refuses.
      { workflowId: 2, workflowKey: 'close_month', canStart: false },
    ],
  );

  it('allows exactly the workflows granted', () => {
    expect(readOnly.canStartWorkflow('escalate_fault')).toBe(true);
    expect(readOnly.startableWorkflows()).toEqual(['escalate_fault']);
  });

  it('refuses a workflow whose grant row exists but withholds start', () => {
    expect(readOnly.canStartWorkflow('close_month')).toBe(false);
    expect(() => readOnly.assertCanStartWorkflow('close_month')).toThrow(ForbiddenError);
  });

  it('refuses a workflow with no grant row at all', () => {
    // The escalation this axis exists to prevent: an agent granted only `read` on one
    // collection must not be able to start a workflow that writes to another.
    expect(() => readOnly.assertCanStartWorkflow('delete_everything')).toThrow(ForbiddenError);
  });

  it('refuses an ungranted workflow and a non-existent one identically', () => {
    // Distinguishing them would let an agent enumerate a tenant's workflows by asking
    // for them one at a time — the same reasoning the tenant resolver uses.
    const ungranted = attempt(() => readOnly.assertCanStartWorkflow('close_month'));
    const unknown = attempt(() => readOnly.assertCanStartWorkflow('no_such_workflow_exists'));

    expect(ungranted.name).toBe(unknown.name);
    // Only the key the caller already supplied differs between the two messages.
    expect(ungranted.message.replace('close_month', 'X')).toBe(
      unknown.message.replace('no_such_workflow_exists', 'X'),
    );
  });

  it('grants no workflows when the axis was never populated', () => {
    // Every agent predating migration 0005 has no rows here, and must therefore start
    // nothing — the safe direction for a default.
    const set = new PermissionSet([grant({ collectionKey: 'work_orders', canRead: true })]);
    expect(set.startableWorkflows()).toEqual([]);
    expect(() => set.assertCanStartWorkflow('escalate_fault')).toThrow(ForbiddenError);
  });

  it('keeps approval requests independent of any collection grant', () => {
    // `request_approval` creates nothing and escalates nothing, so it is a config flag
    // rather than a third axis — but it must still default to off.
    expect(new PermissionSet([], []).canRequestApproval()).toBe(false);
    expect(new PermissionSet([], [], true).canRequestApproval()).toBe(true);
    expect(() => new PermissionSet([], []).assertCanRequestApproval()).toThrow(ForbiddenError);
  });
});

function attempt(fn: () => void): Error {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected the call to be refused, but it was allowed');
}

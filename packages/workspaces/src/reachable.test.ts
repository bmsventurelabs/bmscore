/**
 * The AND rule, in isolation.
 *
 * This is the single highest-risk way the workspace feature can be got wrong: if a
 * per-resource grant and a workspace share are ever OR-ed — or checked independently,
 * with either one sufficient — the share row becomes decorative and a read-only share
 * silently permits writes. No database is needed to pin that down, so none is used.
 */
import { describe, expect, it } from 'vitest';
import { ReachableSet, type ShareGrant } from './reachable.js';
import { effectiveWorkspaceRole } from './resolve.js';

const SALES = 1;
const OPS = 2;

/** An Ops collection, shared into Sales read-only. */
const readOnlyShare: ShareGrant = {
  collectionId: 100,
  ownerWorkspaceId: OPS,
  canRead: true,
  canCreate: false,
  canUpdate: false,
  canDelete: false,
};

const own = { id: 10, workspaceId: SALES };
const shared = { id: 100, workspaceId: OPS };
const foreign = { id: 200, workspaceId: OPS };

const FULL = { canRead: true, canCreate: true, canUpdate: true, canDelete: true };

describe('ReachableSet', () => {
  const set = new ReachableSet(SALES, [readOnlyShare]);

  it('reaches its own workspace without limit', () => {
    expect(set.owns(own)).toBe(true);
    expect(set.ceilingFor(own)).toEqual(FULL);
  });

  it('reaches a shared collection only as far as the share allows', () => {
    expect(set.owns(shared)).toBe(false);
    expect(set.ceilingFor(shared)).toMatchObject({ canRead: true, canUpdate: false });
  });

  it('does not reach an unshared collection in another workspace', () => {
    expect(set.ceilingFor(foreign)).toBeUndefined();
    expect(set.includes(foreign)).toBe(false);
  });

  it('ANDs a full grant down to the share — never ORs it', () => {
    // The case that matters: an agent was granted read *and write* on a collection its
    // workspace can only see read-only. Write must not survive.
    expect(set.intersect(shared, FULL)).toEqual({
      canRead: true,
      canCreate: false,
      canUpdate: false,
      canDelete: false,
    });
  });

  it('ANDs a narrow grant down even inside its own workspace', () => {
    // The share is not the only ceiling; a caller cannot gain rights it never had.
    const readOnlyGrant = { ...FULL, canUpdate: false, canDelete: false, canCreate: false };
    expect(set.intersect(own, readOnlyGrant)).toEqual(readOnlyGrant);
  });

  it('refuses entirely for an unreachable collection, rather than returning all-false', () => {
    // `undefined` and "a ceiling of no permissions" are different answers: the first
    // means "does not exist here", which is what callers must surface, and the second
    // would read as an existing-but-empty grant.
    expect(set.intersect(foreign, FULL)).toBeUndefined();
  });

  it('lists what was shared in, and does not conflate it with what it owns', () => {
    expect(set.sharedCollectionIds()).toEqual([100]);
  });

  it('shares nothing by default', () => {
    const bare = new ReachableSet(SALES);
    expect(bare.includes(shared)).toBe(false);
    expect(bare.includes(own)).toBe(true);
  });
});

describe('effectiveWorkspaceRole', () => {
  it('gives an organisation admin implicit admin in a workspace they are not a member of', () => {
    // The escape hatch: a workspace is created before it has members, and an owner who
    // could not enter it would have created something unreachable.
    expect(effectiveWorkspaceRole('admin', undefined)).toBe('admin');
    expect(effectiveWorkspaceRole('owner', undefined)).toBe('owner');
  });

  it('refuses an ordinary organisation member with no workspace membership', () => {
    expect(effectiveWorkspaceRole('member', undefined)).toBeUndefined();
  });

  it('uses the workspace membership for an ordinary organisation member', () => {
    expect(effectiveWorkspaceRole('member', 'admin')).toBe('admin');
    expect(effectiveWorkspaceRole('member', 'member')).toBe('member');
  });

  it('takes the higher of the implied and explicit roles', () => {
    // An organisation admin who is also workspace owner is owner; one who is only a
    // workspace member keeps their implied admin rather than being demoted by it.
    expect(effectiveWorkspaceRole('admin', 'owner')).toBe('owner');
    expect(effectiveWorkspaceRole('admin', 'member')).toBe('admin');
  });
});

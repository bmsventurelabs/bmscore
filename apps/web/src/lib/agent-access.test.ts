import { describe, expect, it } from 'vitest';
import {
  ACTION_LABELS,
  grantsAnything,
  summariseAccess,
  toggleGrant,
  type AccessGrants,
} from './agent-access';

const collections = [
  { key: 'customers', name: 'Customers' },
  { key: 'parts', name: 'Parts' },
  { key: 'work_orders', name: 'Work Orders' },
];

const row = (read = false, create = false, update = false, del = false) => ({
  read,
  create,
  update,
  delete: del,
});

describe('ACTION_LABELS', () => {
  /*
    The whole point of the mapping. The backend's words stay on the wire; the person
    ticking these boxes is deciding what an agent may do to their work, not reviewing a
    CRUD table.
  */
  it('uses the person’s words, not the API’s', () => {
    expect(ACTION_LABELS).toEqual({
      read: 'View',
      create: 'Add',
      update: 'Edit',
      delete: 'Delete',
    });
  });
});

describe('summariseAccess', () => {
  it('says nothing when nothing is granted', () => {
    expect(summariseAccess({}, collections)).toEqual([]);
  });

  it('groups by verb rather than by table', () => {
    const grants: AccessGrants = {
      customers: row(true),
      parts: row(true, true),
      work_orders: row(true, false, true),
    };
    expect(summariseAccess(grants, collections)).toEqual([
      'It can view Customers, Parts and Work Orders.',
      'It can add to Parts.',
      'It can edit Work Orders.',
    ]);
  });

  it('reads naturally for a single table', () => {
    expect(summariseAccess({ parts: row(true) }, collections)).toEqual(['It can view Parts.']);
  });

  it('mentions deletion, which is the one people most want to check', () => {
    const grants: AccessGrants = { work_orders: row(true, false, false, true) };
    expect(summariseAccess(grants, collections)).toContain('It can delete from Work Orders.');
  });

  // A grant on a table that has since been deleted must not put a blank into the sentence.
  it('ignores grants for tables that are no longer there', () => {
    expect(summariseAccess({ gone: row(true) }, collections)).toEqual([]);
  });
});

describe('toggleGrant', () => {
  /*
    Reading is the floor: the agent has no tool that writes without first finding the
    record, so a create-without-read grant is a permission that cannot be used.
  */
  it('turns reading on when anything else is granted', () => {
    expect(toggleGrant(row(), 'update', true)).toMatchObject({ read: true, update: true });
  });

  it('turns everything off when reading is revoked', () => {
    expect(toggleGrant(row(true, true, true, true), 'read', false)).toEqual(row());
  });

  it('leaves the other actions alone when granting reading', () => {
    expect(toggleGrant(row(false, false, true), 'read', true)).toMatchObject({
      read: true,
      update: true,
    });
  });

  it('does not resurrect reading when revoking something else', () => {
    expect(toggleGrant(row(true, true), 'create', false)).toEqual(row(true));
  });
});

describe('grantsAnything', () => {
  it('is false for an untouched matrix', () => {
    expect(grantsAnything({ parts: row(), customers: row() })).toBe(false);
  });

  it('is true as soon as one box is ticked', () => {
    expect(grantsAnything({ parts: row(), customers: row(true) })).toBe(true);
  });
});

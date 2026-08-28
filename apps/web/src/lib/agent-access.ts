/**
 * What an agent may reach, in the words a person uses.
 *
 * ## Why the labels differ from the API's
 *
 * The backend's actions are `read` / `create` / `update` / `delete`, and they stay that
 * way — `PermissionGrantPayload` is unchanged and this file never touches the wire.
 * What changes is what the matrix *says*. "Create" and "Update" are the words a schema
 * uses about rows; "Add" and "Edit" are the words a person uses about their own records,
 * and the person ticking these boxes is deciding what an agent may do to their work, not
 * reviewing a CRUD table.
 *
 * The mapping is one-way and lives here alone, so a label can never drift into a payload.
 *
 * ## The summary
 *
 * A 32-checkbox grid is precise and unreadable. `summariseAccess` turns it back into
 * sentences — the same information, in the form somebody can check against what they
 * *meant*. It is deliberately grouped by verb rather than by table: the dangerous mistake
 * is not "which tables did I tick" but "wait, what can it delete?".
 */

export const ACCESS_ACTIONS = ['read', 'create', 'update', 'delete'] as const;
export type AccessAction = (typeof ACCESS_ACTIONS)[number];

/** The API's word → the person's word. Never used to build a payload. */
export const ACTION_LABELS: Record<AccessAction, string> = {
  read: 'View',
  create: 'Add',
  update: 'Edit',
  delete: 'Delete',
};

/** The verb as it reads mid-sentence: "It can *add* Parts". */
const ACTION_VERBS: Record<AccessAction, string> = {
  read: 'view',
  create: 'add to',
  update: 'edit',
  delete: 'delete from',
};

export type AccessGrants = Record<string, Record<AccessAction, boolean>>;

/** Joins names the way a person would: "A, B and C". */
function list(names: string[]): string {
  if (names.length === 0) return '';
  if (names.length === 1) return names[0]!;
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

export interface NamedCollection {
  key: string;
  name: string;
}

/**
 * The grid as sentences, one per verb that is used at all.
 *
 * Returns an empty array when nothing is granted — the caller says so in its own words,
 * because "this agent can reach nothing" is a state worth a sentence of its own rather
 * than an absent summary.
 */
export function summariseAccess(
  grants: AccessGrants,
  collections: readonly NamedCollection[],
): string[] {
  const sentences: string[] = [];

  for (const action of ACCESS_ACTIONS) {
    const names = collections
      .filter((collection) => grants[collection.key]?.[action])
      .map((collection) => collection.name);

    if (names.length === 0) continue;

    sentences.push(
      action === 'read'
        ? `It can view ${list(names)}.`
        : `It can ${ACTION_VERBS[action]} ${list(names)}.`,
    );
  }

  return sentences;
}

/**
 * Applies one tick, with the two rules the backend's tool surface implies.
 *
 * Reading is the floor: the agent has no tool that writes without first finding the
 * record, so a create-without-read grant is a permission that cannot be used. Turning
 * read *off* therefore turns everything off, and turning anything else on turns read on.
 *
 * A pure function rather than logic inside the checkbox handler, so both rules are
 * testable and there is one place they can be got wrong.
 */
export function toggleGrant(
  row: Record<AccessAction, boolean>,
  action: AccessAction,
  value: boolean,
): Record<AccessAction, boolean> {
  const next = { ...row, [action]: value };
  if (action !== 'read' && value) next.read = true;
  if (action === 'read' && !value) {
    next.create = false;
    next.update = false;
    next.delete = false;
  }
  return next;
}

/** Whether the agent can reach anything at all. */
export function grantsAnything(grants: AccessGrants): boolean {
  return Object.values(grants).some((row) => ACCESS_ACTIONS.some((action) => row[action]));
}

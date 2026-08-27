/**
 * Turning a user id into a person.
 *
 * Deliberately not `server-only`: the cells and pickers that render people are Client
 * Components, so the *lookup* has to be a plain value a Server Component can build and
 * pass down. That shape — an already-resolved index rather than a fetch — is what keeps
 * a table of 200 rows from becoming 200 profile requests, and it is why nothing here
 * knows how to call the API.
 *
 * Every function takes the possibility of not knowing seriously. The directory is a
 * projection of Cognito and is allowed to lag it, and a `user` field can hold somebody
 * who has since left the organisation and has no membership row left to name them by.
 * So the fallback ladder is display name → email → the id itself, in every renderer,
 * because an id is at least true.
 */

/** The parts of a person any renderer here needs. Matches both `MeView` and the directory. */
export interface Person {
  user_id: string;
  email: string | null;
  display_name: string | null;
}

/**
 * User id → the label to show.
 *
 * A plain object rather than a `Map` so it crosses the server/client boundary as
 * ordinary data, and so a component can be handed one without caring where it came from.
 */
export type PeopleIndex = Record<string, string>;

/**
 * What to call someone.
 *
 * The email is the fallback rather than "Unknown" because it is what a colleague would
 * actually recognise, and it is the one thing a membership row carries even for a person
 * the projection has never seen.
 */
export function personLabel(person: Person): string {
  return person.display_name ?? person.email ?? person.user_id;
}

export function toPeopleIndex(people: readonly Person[]): PeopleIndex {
  const index: PeopleIndex = {};
  for (const person of people) index[person.user_id] = personLabel(person);
  return index;
}

/**
 * The label for one id, falling back to the id.
 *
 * Reaching the fallback means the id belongs to nobody in this organisation's
 * directory — most often somebody who has left — so showing the raw value is the honest
 * answer rather than a placeholder that claims more than we know. Callers that can
 * distinguish it visually should: see `isResolved`.
 */
export function labelFor(index: PeopleIndex, userId: string | null | undefined): string {
  if (!userId) return '';
  return index[userId] ?? userId;
}

/** Whether the directory could name this id, so a renderer can mark the ones it could not. */
export function isResolved(index: PeopleIndex, userId: string | null | undefined): boolean {
  return Boolean(userId && index[userId]);
}

/**
 * Initials for an avatar, from whatever label we have.
 *
 * Two letters from a real name, one from an email — `ayanda@…` has no surname to take a
 * second letter from, and `AY` reads as an abbreviation rather than as initials.
 */
export function initialsFor(label: string): string {
  const trimmed = label.trim();
  if (trimmed.length === 0) return '?';
  if (trimmed.includes('@')) return trimmed.charAt(0).toUpperCase();

  const parts = trimmed.split(/\s+/).filter(Boolean);
  const first = parts[0]?.charAt(0) ?? '';
  const last = parts.length > 1 ? (parts[parts.length - 1]?.charAt(0) ?? '') : '';
  return (first + last).toUpperCase() || '?';
}

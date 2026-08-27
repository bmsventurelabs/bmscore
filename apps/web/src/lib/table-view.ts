/**
 * The table's view state — filters, sort and position — encoded in the URL.
 *
 * It lives in `searchParams` rather than React state so the grid can stay a Server
 * Component: the page reads the query string, asks the API for exactly that page of
 * records, and renders it. A filtered view is then also a link somebody can send, and
 * the browser's back button steps through the table the way it steps through anything
 * else.
 *
 * Pagination is keyset, not offset. The API returns `next_cursor` and `has_more` and
 * deliberately never counts the table, so there is no total and no page *numbers* to
 * jump to — `COUNT(*)` on a large collection is the query the engine exists to avoid.
 * What can be offered honestly is Previous, Next, and which page you are on, so the
 * trail of cursors is carried in the URL and "Previous" pops it.
 */
import type { Filter, RecordQuery } from './server/api';

export interface TableView {
  filters: Filter[];
  match: 'all' | 'any';
  sort: { field: string; direction: 'asc' | 'desc' } | null;
  /** The cursor for the page being shown; empty means the first page. */
  cursors: string[];
}

/** Mirrors `MAX_PAGE_SIZE` / `DEFAULT_PAGE_SIZE` in the records package. */
export const PAGE_SIZE = 50;
export const MAX_FILTERS = 25;

export interface TableSearchParams {
  filters?: string;
  match?: string;
  sort?: string;
  dir?: string;
  cursors?: string;
}

/**
 * Filters travel as JSON in one parameter rather than as bracketed keys.
 *
 * The API takes the same shape (`POST .../records/query` has a nested body precisely
 * because Fastify does not decode bracket syntax), so one JSON blob keeps the two ends
 * describing filters the same way, and a malformed one degrades to "no filters" rather
 * than to a 400.
 */
export function parseView(params: TableSearchParams): TableView {
  let filters: Filter[] = [];
  if (params.filters) {
    try {
      const parsed: unknown = JSON.parse(params.filters);
      if (Array.isArray(parsed)) {
        filters = parsed
          .filter(
            (entry): entry is Filter =>
              typeof entry === 'object' &&
              entry !== null &&
              typeof (entry as Filter).field === 'string' &&
              typeof (entry as Filter).operator === 'string',
          )
          .slice(0, MAX_FILTERS);
      }
    } catch {
      // A hand-edited or truncated URL should show the unfiltered table, not an error.
    }
  }

  const direction = params.dir === 'desc' ? 'desc' : 'asc';

  return {
    filters,
    match: params.match === 'any' ? 'any' : 'all',
    sort: params.sort ? { field: params.sort, direction } : null,
    cursors: params.cursors ? params.cursors.split(',').filter(Boolean) : [],
  };
}

/** The body for `POST .../records/query`. */
export function toQuery(view: TableView): RecordQuery {
  return {
    filters: view.filters,
    match: view.match,
    sort: view.sort,
    limit: PAGE_SIZE,
    cursor: view.cursors.at(-1) ?? null,
  };
}

/** Serialises a view back into a query string, omitting everything at its default. */
export function toSearchParams(view: TableView): string {
  const params = new URLSearchParams();
  if (view.filters.length > 0) params.set('filters', JSON.stringify(view.filters));
  if (view.match === 'any') params.set('match', 'any');
  if (view.sort) {
    params.set('sort', view.sort.field);
    if (view.sort.direction === 'desc') params.set('dir', 'desc');
  }
  if (view.cursors.length > 0) params.set('cursors', view.cursors.join(','));
  const query = params.toString();
  return query ? `?${query}` : '';
}

/**
 * Any change to filters or sort resets to the first page.
 *
 * A cursor encodes the sort key of the last row seen, so carrying it across a sort or
 * filter change would ask the API to seek past a value that no longer orders anything.
 */
export function withFilters(view: TableView, filters: Filter[], match: 'all' | 'any'): TableView {
  return { ...view, filters: filters.slice(0, MAX_FILTERS), match, cursors: [] };
}

export function withSort(view: TableView, field: string): TableView {
  const direction: 'asc' | 'desc' =
    view.sort?.field === field && view.sort.direction === 'asc' ? 'desc' : 'asc';
  return { ...view, sort: { field, direction }, cursors: [] };
}

export function withoutSort(view: TableView): TableView {
  return { ...view, sort: null, cursors: [] };
}

export function nextPage(view: TableView, cursor: string): TableView {
  return { ...view, cursors: [...view.cursors, cursor] };
}

export function previousPage(view: TableView): TableView {
  return { ...view, cursors: view.cursors.slice(0, -1) };
}

/** 1-based, and all that can be said: there is no total to count towards. */
export function pageNumber(view: TableView): number {
  return view.cursors.length + 1;
}

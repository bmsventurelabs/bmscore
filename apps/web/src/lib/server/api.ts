/**
 * Server-side client for the bmscore API.
 *
 * All calls originate on the SvelteKit server so the access token stays in the
 * httpOnly cookie and is attached here, out of reach of browser JavaScript.
 */
import { env } from '$env/dynamic/private';
import type { Session } from './session';

export interface ApiError {
  code: string;
  message: string;
}

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiRequestError';
  }
}

function baseUrl(): string {
  return env.API_BASE_URL ?? 'http://localhost:3000';
}

export async function apiFetch<T>(
  session: Session,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const response = await fetch(`${baseUrl()}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${session.accessToken}`,
      ...init.headers,
    },
  });

  const text = await response.text();
  const body = text ? (JSON.parse(text) as unknown) : undefined;

  if (!response.ok) {
    const error = (body as { error?: ApiError } | undefined)?.error;
    throw new ApiRequestError(
      response.status,
      error?.code ?? 'unknown_error',
      error?.message ?? `Request failed with status ${response.status}`,
    );
  }

  return body as T;
}

export interface OrganisationSummary {
  organisation_id: string;
  name: string;
  role: 'owner' | 'admin' | 'member';
  tenant_status: string;
}

export interface OrganisationDetail {
  organisation: { organisation_id: string; name: string };
  role: string;
  tenant: {
    status: string;
    schema_version: number;
    capacity_policy: string;
    region: string;
  };
}

export interface DashboardView {
  organisation_id: string;
  role: string;
  tenant: {
    database_name: string;
    connected_as: string;
    migrations_applied: number;
    schema_version: number;
  };
}

// ---------------------------------------------------------------------------
// Phase 2 — dynamic system of record
// ---------------------------------------------------------------------------

export type FieldType =
  | 'text'
  | 'long_text'
  | 'number'
  | 'boolean'
  | 'date'
  | 'datetime'
  | 'single_select'
  | 'relationship'
  | 'user'
  | 'file';

export interface FieldView {
  key: string;
  name: string;
  type: FieldType;
  required: boolean;
  unique: boolean;
  options: { choices?: string[] };
  /** Target collection *key*, for relationship fields. */
  related_collection: string | null;
  position: number;
}

export interface CollectionView {
  key: string;
  name: string;
  description: string | null;
  is_system: boolean;
  fields: FieldView[];
}

export interface LinkedRecord {
  id: string;
  label: string | null;
}

export interface AttachedFile {
  id: string;
  file_name: string;
  content_type: string | null;
  size_bytes: number | null;
  status: string;
}

export type RecordFieldValue = string | number | boolean | null | LinkedRecord[] | AttachedFile[];

export interface RecordViewData {
  id: string;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  updated_by: string | null;
  fields: Record<string, RecordFieldValue>;
}

export interface RecordPage {
  records: RecordViewData[];
  next_cursor: string | null;
  has_more: boolean;
}

export interface Filter {
  field: string;
  operator: string;
  value?: string | number | boolean | null | string[];
}

export interface RecordQuery {
  filters?: Filter[];
  match?: 'all' | 'any';
  sort?: { field: string; direction: 'asc' | 'desc' } | null;
  limit?: number;
  cursor?: string | null;
}

export interface NewFieldInput {
  name: string;
  type: FieldType;
  required?: boolean;
  unique?: boolean;
  options?: { choices?: string[] };
  relatedCollection?: string;
}

export interface UploadTicket {
  file_id: string;
  upload_url: string;
  s3_key: string;
}

const json = (body: unknown): RequestInit => ({
  method: 'POST',
  body: JSON.stringify(body),
});

export const api = {
  listOrganisations: (session: Session) =>
    apiFetch<{ organisations: OrganisationSummary[] }>(session, '/api/organisations'),

  getOrganisation: (session: Session, organisationId: string) =>
    apiFetch<OrganisationDetail>(session, `/api/organisations/${organisationId}`),

  createOrganisation: (session: Session, name: string) =>
    apiFetch<{ organisation: { organisation_id: string; name: string } }>(
      session,
      '/api/organisations',
      { method: 'POST', body: JSON.stringify({ name }) },
    ),

  getDashboard: (session: Session, organisationId: string) =>
    apiFetch<DashboardView>(session, `/api/organisations/${organisationId}/dashboard`),

  // --- collections ---------------------------------------------------------

  listCollections: (session: Session, org: string) =>
    apiFetch<{ collections: CollectionView[] }>(session, `/api/organisations/${org}/collections`),

  getCollection: (session: Session, org: string, key: string) =>
    apiFetch<{ collection: CollectionView }>(
      session,
      `/api/organisations/${org}/collections/${encodeURIComponent(key)}`,
    ),

  createCollection: (
    session: Session,
    org: string,
    input: { name: string; description?: string | null; fields?: NewFieldInput[] },
  ) =>
    apiFetch<{ collection: CollectionView }>(
      session,
      `/api/organisations/${org}/collections`,
      json(input),
    ),

  renameCollection: (session: Session, org: string, key: string, name: string) =>
    apiFetch<{ collection: CollectionView }>(
      session,
      `/api/organisations/${org}/collections/${encodeURIComponent(key)}`,
      { method: 'PATCH', body: JSON.stringify({ name }) },
    ),

  deleteCollection: (session: Session, org: string, key: string) =>
    apiFetch<void>(session, `/api/organisations/${org}/collections/${encodeURIComponent(key)}`, {
      method: 'DELETE',
    }),

  addField: (session: Session, org: string, key: string, input: NewFieldInput) =>
    apiFetch<{ field: FieldView }>(
      session,
      `/api/organisations/${org}/collections/${encodeURIComponent(key)}/fields`,
      json(input),
    ),

  deleteField: (session: Session, org: string, key: string, fieldKey: string) =>
    apiFetch<void>(
      session,
      `/api/organisations/${org}/collections/${encodeURIComponent(key)}/fields/${encodeURIComponent(fieldKey)}`,
      { method: 'DELETE' },
    ),

  // --- records -------------------------------------------------------------

  queryRecords: (session: Session, org: string, key: string, query: RecordQuery) =>
    apiFetch<RecordPage>(
      session,
      `/api/organisations/${org}/collections/${encodeURIComponent(key)}/records/query`,
      json(query),
    ),

  getRecord: (session: Session, org: string, key: string, recordId: string) =>
    apiFetch<{ record: RecordViewData }>(
      session,
      `/api/organisations/${org}/collections/${encodeURIComponent(key)}/records/${recordId}`,
    ),

  createRecord: (session: Session, org: string, key: string, values: Record<string, unknown>) =>
    apiFetch<{ record: RecordViewData }>(
      session,
      `/api/organisations/${org}/collections/${encodeURIComponent(key)}/records`,
      json(values),
    ),

  updateRecord: (
    session: Session,
    org: string,
    key: string,
    recordId: string,
    values: Record<string, unknown>,
  ) =>
    apiFetch<{ record: RecordViewData }>(
      session,
      `/api/organisations/${org}/collections/${encodeURIComponent(key)}/records/${recordId}`,
      { method: 'PATCH', body: JSON.stringify(values) },
    ),

  deleteRecord: (session: Session, org: string, key: string, recordId: string) =>
    apiFetch<void>(
      session,
      `/api/organisations/${org}/collections/${encodeURIComponent(key)}/records/${recordId}`,
      { method: 'DELETE' },
    ),

  // --- files ---------------------------------------------------------------

  requestUpload: (
    session: Session,
    org: string,
    key: string,
    fieldKey: string,
    input: { file_name: string; content_type?: string; record_id?: string },
  ) =>
    apiFetch<UploadTicket>(
      session,
      `/api/organisations/${org}/collections/${encodeURIComponent(key)}/fields/${encodeURIComponent(fieldKey)}/uploads`,
      json(input),
    ),

  completeUpload: (session: Session, org: string, fileId: string, recordId: string) =>
    apiFetch<{ file: AttachedFile }>(
      session,
      `/api/organisations/${org}/files/${fileId}/complete`,
      json({ record_id: recordId }),
    ),

  fileDownloadUrl: (session: Session, org: string, fileId: string) =>
    apiFetch<{ download_url: string }>(
      session,
      `/api/organisations/${org}/files/${fileId}/download-url`,
    ),

  deleteFile: (session: Session, org: string, fileId: string) =>
    apiFetch<void>(session, `/api/organisations/${org}/files/${fileId}`, { method: 'DELETE' }),
};

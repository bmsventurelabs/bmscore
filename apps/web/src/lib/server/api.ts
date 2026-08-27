/**
 * Server-side client for the bmscore API.
 *
 * All calls originate on the Next.js server so the access token stays in the
 * httpOnly cookie and is attached here, out of reach of browser JavaScript.
 * The `server-only` import makes that a build error rather than a convention:
 * importing this module from a Client Component fails the build.
 *
 * This app is a pure HTTP client. It never imports a `@bmscore/*` package and
 * never resolves a tenant itself — the API re-verifies the caller's membership
 * on every call, which is where that decision belongs.
 */
import 'server-only';
import { refresh } from './cognito';
import { writeSession, type Session } from './session';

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
  // Server-only on purpose: no NEXT_PUBLIC_ prefix, so it is never inlined into
  // a client bundle. In the deployed task this is the API's Cloud Map address.
  return process.env.API_BASE_URL ?? 'http://localhost:3000';
}

/**
 * Exchanges the refresh token for a new access token, returning it, or `null` if the
 * refresh token is itself expired or revoked — in which case the caller lets the
 * original 401 stand and the guard sends the user to /login.
 */
async function refreshSession(refreshToken: string): Promise<string | null> {
  let tokens: Awaited<ReturnType<typeof refresh>>;
  try {
    tokens = await refresh(refreshToken);
  } catch {
    return null;
  }

  try {
    await writeSession(tokens);
  } catch {
    // Rendering a Server Component: cookies are read-only here. The token is still
    // good for this request, which is what the caller needs.
  }

  return tokens.accessToken;
}

async function send(accessToken: string, path: string, init: RequestInit): Promise<Response> {
  return fetch(`${baseUrl()}${path}`, {
    ...init,
    headers: {
      // Only declare a JSON body when there is one. Fastify rejects
      // `content-type: application/json` with an empty body — "Body cannot be empty
      // when content-type is set to 'application/json'" — which made every bodyless
      // DELETE fail before it left the building. Sending the header unconditionally
      // also forced callers with nothing to send to invent a `'{}'` body.
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      authorization: `Bearer ${accessToken}`,
      ...init.headers,
    },
  });
}

export async function apiFetch<T>(
  session: Session,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  let response = await send(session.accessToken, path, init);

  // One retry on 401, and only on 401.
  //
  // `refresh()` has existed in cognito.ts since the rewrite with nothing calling it,
  // so an expired access token bounced the user to /login while a perfectly good
  // refresh token sat in the cookie jar. That was survivable when the app was two
  // pages; a table people sit on for an hour makes it constant. The retry is here
  // rather than in a wrapper so every one of the ~50 call sites gets it without
  // opting in.
  //
  // Note this can only rewrite the cookie from a Server Action or Route Handler —
  // Next.js forbids cookie writes while rendering. From a Server Component the
  // retried request still succeeds; the new token just is not persisted, and the
  // next mutation persists it. `refreshSession` swallows that specific failure.
  if (response.status === 401 && session.refreshToken) {
    const renewed = await refreshSession(session.refreshToken);
    if (renewed) {
      response = await send(renewed, path, init);
    }
  }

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

/**
 * A raw `Response`, for a body that must not be buffered.
 *
 * `apiFetch` reads the whole body and JSON-parses it, which is exactly wrong for an
 * event stream: the point of streaming is that the first token arrives before the last
 * one exists. This shares the auth and the 401-refresh retry and then hands the response
 * over untouched, so the caller can pipe it.
 *
 * Non-2xx still comes back as a Response rather than a throw — the caller is a route
 * handler that has to decide what to put on the wire, and by the time a stream fails the
 * status line may already be committed.
 */
export async function apiStream(
  session: Session,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  let response = await send(session.accessToken, path, init);

  if (response.status === 401 && session.refreshToken) {
    const renewed = await refreshSession(session.refreshToken);
    if (renewed) response = await send(renewed, path, init);
  }

  return response;
}

export interface OrganisationSummary {
  organisation_id: string;
  name: string;
  role: 'owner' | 'admin' | 'member';
  tenant_status: string;
}

/**
 * A workspace, as the API projects it.
 *
 * `id` is included because the API returns it and share grants are addressed by
 * collection id — but nothing in the browser should ever *send* it as authorisation.
 * The workspace a request is for is the `key` in its URL, resolved server-side.
 */
export interface WorkspaceSummary {
  id: number;
  key: string;
  name: string;
  description: string | null;
  is_default: boolean;
  created_at: string;
}

/** A workspace membership row, as `GET .../workspaces/:key/members` returns it. */
export interface WorkspaceMemberView {
  workspaceId: number;
  userId: string;
  role: 'owner' | 'admin' | 'member';
  createdAt: string;
}

export interface WorkspaceDetail {
  workspace: { id: number; key: string; name: string };
  role: 'owner' | 'admin' | 'member';
  /** Collection ids shared *into* this workspace from another one. */
  shared_collection_ids: number[];
}

export interface OrganisationDetail {
  organisation: { organisation_id: string; name: string };
  role: string;
  tenant: {
    status: string;
    schema_version: number;
    capacity_policy: string;
    region: string;
    plan_key: string;
    plan_name: string;
    plan_status: string;
    /** `shared` or `dedicated` — the kind of infrastructure, never which cluster. */
    infra_mode: string;
  };
}

/**
 * The signed-in user's own profile, from `GET /api/me`.
 *
 * `email` and `display_name` are nullable because the projection can lag Cognito —
 * see the note on the API's `users` table. Every renderer therefore has to have an
 * answer for "we do not know this person's name yet", which is why `personLabel`
 * exists rather than each call site inventing its own fallback.
 */
export interface MeView {
  user_id: string;
  email: string | null;
  display_name: string | null;
  preferences: {
    theme?: 'system' | 'light' | 'dark';
    locale?: string;
    timezone?: string;
    date_format?: 'iso' | 'day_first' | 'month_first';
  };
}

/** Somebody else in the same organisation, from the directory. */
export interface DirectoryUserView {
  user_id: string;
  email: string | null;
  display_name: string | null;
  role: 'owner' | 'admin' | 'member';
  joined_at: string;
}

export interface PlanView {
  key: string;
  name: string;
  infra_mode: string;
  is_trial: boolean;
  trial_days?: number;
}

export interface TemplateView {
  key: string;
  name: string;
  description: string;
  collectionNames: string[];
  agentName: string;
  workflowName: string;
  /** null when this organisation has never installed it. */
  status: 'installing' | 'installed' | 'failed' | null;
  installed_at: string | null;
  error: string | null;
}

export interface UsageView {
  organisation_id: string;
  usage_date: string;
  agent_runs: number;
  workflow_runs: number;
  records_written: number;
  storage_bytes: number;
  input_tokens: number;
  output_tokens: number;
  updated_at: string;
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

/** A field value as the API *returns* it, with relationships and files hydrated. */
export type RecordFieldValue = string | number | boolean | null | LinkedRecord[] | AttachedFile[];

/**
 * A field value as the API *accepts* it, matching `RecordValuesSchema`.
 *
 * Deliberately not the same type as `RecordFieldValue`. A relationship reads back as
 * `LinkedRecord[]` — objects carrying a label, so a cell can be rendered without a
 * second query — but is written as a plain array of record ids. Conflating the two
 * would send label objects the API rejects, so the drawer converts on the way out.
 */
export type RecordWriteValue = string | number | boolean | null | string[];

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

// --- agents (plan.md §25-§29) -------------------------------------------------

export interface ModelOption {
  key: string;
  label: string;
  tier: 'fast' | 'balanced' | 'frontier';
  default: boolean;
}

export interface AgentVersionView {
  id: number;
  version: number;
  instructions: string;
  model: string;
  config: { memoryEnabled?: boolean; temperature?: number };
}

export interface AgentSummaryView {
  id: number;
  key: string;
  name: string;
  description: string | null;
  status: 'draft' | 'published' | 'archived';
  publishedVersion: number | null;
  latestVersion: number | null;
  updatedAt: string;
}

export interface AgentPermissionView {
  collectionKey: string;
  collectionName: string;
  canRead: boolean;
  canCreate: boolean;
  canUpdate: boolean;
  canDelete: boolean;
}

export interface AgentDetailView extends AgentSummaryView {
  draft: AgentVersionView | null;
  published: AgentVersionView | null;
  permissions: AgentPermissionView[];
}

export interface AgentThreadView {
  id: number;
  threadId: string;
  title: string | null;
  updatedAt: string;
}

export interface PermissionGrantPayload {
  collection: string;
  read: boolean;
  create: boolean;
  update: boolean;
  delete: boolean;
}

// ---------------------------------------------------------------------------
// Workflows, runs and approvals (Phase 4)
// ---------------------------------------------------------------------------

export interface WorkflowSummaryView {
  id: number;
  key: string;
  name: string;
  description: string | null;
  isEnabled: boolean;
  currentVersion: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowVersionView {
  version: number;
  createdBy: string | null;
  createdAt: string;
}

export interface WorkflowTriggerView {
  id: number;
  workflowId: number;
  triggerType: 'manual' | 'record.created' | 'record.updated' | 'schedule';
  config: {
    collection?: string;
    fields?: string[];
    schedule_expression?: string;
    timezone?: string;
  };
  isEnabled: boolean;
  externalId: string | null;
}

export interface WorkflowRunView {
  id: number;
  workflowId: number;
  workflowKey: string;
  workflowVersion: number;
  threadId: string;
  status: 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled';
  triggerType: string | null;
  input: unknown;
  output: unknown;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface ApprovalView {
  id: number;
  workflowRunId: number | null;
  workflowKey: string | null;
  stepId: string | null;
  title: string;
  description: string | null;
  status: 'pending' | 'approved' | 'rejected';
  requestedBy: string | null;
  decidedBy: string | null;
  decisionNote: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface WorkflowRunDetail {
  run: WorkflowRunView;
  approvals: {
    id: string;
    step_id: string | null;
    title: string;
    description: string | null;
    status: string;
    decided_by: string | null;
    decision_note: string | null;
    created_at: string;
    decided_at: string | null;
  }[];
  waits: {
    id: string;
    step_id: string;
    wait_type: string;
    wait_key: string | null;
    status: string;
    created_at: string;
    resolved_at: string | null;
  }[];
  agent_runs: {
    id: string;
    model: string;
    status: string;
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
    error: string | null;
    started_at: string;
    completed_at: string | null;
  }[];
}

export const api = {
  /** The caller's own profile. Self-heals a missing projection row server-side. */
  getMe: (session: Session) => apiFetch<{ user: MeView }>(session, '/api/me'),

  updateMe: (
    session: Session,
    input: { display_name?: string; preferences?: MeView['preferences'] },
  ) =>
    apiFetch<{ user: MeView }>(session, '/api/me', {
      method: 'PATCH',
      body: JSON.stringify(input),
    }),

  /**
   * Everyone in the organisation, so an id can be rendered as a person.
   *
   * Readable by any member, unlike `listWorkspaceMembers` — which is why this, not
   * that, is what the `user` field picker offers: a `user` field holds an organisation
   * member, and an ordinary member has to be able to pick one.
   */
  listOrganisationUsers: (session: Session, organisationId: string) =>
    apiFetch<{ users: DirectoryUserView[] }>(session, `/api/organisations/${organisationId}/users`),

  listOrganisations: (session: Session) =>
    apiFetch<{ organisations: OrganisationSummary[] }>(session, '/api/organisations'),

  getOrganisation: (session: Session, organisationId: string) =>
    apiFetch<OrganisationDetail>(session, `/api/organisations/${organisationId}`),

  listPlans: (session: Session) => apiFetch<{ plans: PlanView[] }>(session, '/api/plans'),

  /**
   * The workspaces this user may enter — not every workspace in the tenant.
   *
   * Organisation-scoped, like `listOrganisations`, because you have to ask which
   * workspaces exist before you can be in one.
   */
  listWorkspaces: (session: Session, organisationId: string) =>
    apiFetch<{ workspaces: WorkspaceSummary[] }>(
      session,
      `/api/organisations/${organisationId}/workspaces`,
    ),

  getWorkspace: (session: Session, organisationId: string, workspaceKey: string) =>
    apiFetch<WorkspaceDetail>(
      session,
      `/api/organisations/${organisationId}/workspaces/${encodeURIComponent(workspaceKey)}`,
    ),

  /**
   * Renames a workspace. The `key` is deliberately not renameable — it is the
   * workspace's identity, and it is what every URL and audit row already points at.
   */
  renameWorkspace: (
    session: Session,
    organisationId: string,
    workspaceKey: string,
    input: { name?: string; description?: string },
  ) =>
    apiFetch<{ workspace: WorkspaceSummary }>(
      session,
      `/api/organisations/${organisationId}/workspaces/${encodeURIComponent(workspaceKey)}`,
      { method: 'PATCH', body: JSON.stringify(input) },
    ),

  listWorkspaceMembers: (session: Session, organisationId: string, workspaceKey: string) =>
    apiFetch<{ members: WorkspaceMemberView[] }>(
      session,
      `/api/organisations/${organisationId}/workspaces/${encodeURIComponent(workspaceKey)}/members`,
    ),

  /** Upsert — one verb, because adding a member and changing their role are one intent. */
  putWorkspaceMember: (
    session: Session,
    organisationId: string,
    workspaceKey: string,
    userId: string,
    role: 'owner' | 'admin' | 'member',
  ) =>
    apiFetch<{ member: WorkspaceMemberView }>(
      session,
      `/api/organisations/${organisationId}/workspaces/${encodeURIComponent(workspaceKey)}/members/${encodeURIComponent(userId)}`,
      { method: 'PUT', body: JSON.stringify({ role }) },
    ),

  removeWorkspaceMember: (
    session: Session,
    organisationId: string,
    workspaceKey: string,
    userId: string,
  ) =>
    apiFetch<void>(
      session,
      `/api/organisations/${organisationId}/workspaces/${encodeURIComponent(workspaceKey)}/members/${encodeURIComponent(userId)}`,
      { method: 'DELETE' },
    ),

  createWorkspace: (
    session: Session,
    organisationId: string,
    input: { name: string; description?: string },
  ) =>
    apiFetch<{ workspace: WorkspaceSummary }>(
      session,
      `/api/organisations/${organisationId}/workspaces`,
      json(input),
    ),

  createOrganisation: (
    session: Session,
    name: string,
    options: { capacityPolicy?: string; planKey?: string } = {},
  ) =>
    apiFetch<{ organisation: { organisation_id: string; name: string } }>(
      session,
      '/api/organisations',
      {
        method: 'POST',
        body: JSON.stringify({
          name,
          ...(options.planKey ? { planKey: options.planKey } : {}),
          ...(options.capacityPolicy ? { capacityPolicy: options.capacityPolicy } : {}),
        }),
      },
    ),

  getUsage: (session: Session, organisationId: string) =>
    apiFetch<{ usage_date: string; usage: UsageView | null }>(
      session,
      `/api/organisations/${organisationId}/usage`,
    ),

  // --- templates -----------------------------------------------------------

  listTemplates: (session: Session, org: string, ws: string) =>
    apiFetch<{ templates: TemplateView[] }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/templates`,
    ),

  installTemplate: (session: Session, org: string, ws: string, templateKey: string) =>
    apiFetch<{ template_key: string; status: string; mode: string }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/templates/${templateKey}/install`,
      // No body: the template key is in the path. `send` omits the JSON content-type
      // when there is nothing to send, so this no longer needs a `'{}'` placeholder.
      { method: 'POST' },
    ),

  getDashboard: (session: Session, organisationId: string) =>
    apiFetch<DashboardView>(session, `/api/organisations/${organisationId}/dashboard`),

  // --- collections ---------------------------------------------------------

  listCollections: (session: Session, org: string, ws: string) =>
    apiFetch<{ collections: CollectionView[] }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/collections`,
    ),

  getCollection: (session: Session, org: string, ws: string, key: string) =>
    apiFetch<{ collection: CollectionView }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/collections/${encodeURIComponent(key)}`,
    ),

  createCollection: (
    session: Session,
    org: string,
    ws: string,
    input: { name: string; description?: string | null; fields?: NewFieldInput[] },
  ) =>
    apiFetch<{ collection: CollectionView }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/collections`,
      json(input),
    ),

  renameCollection: (session: Session, org: string, ws: string, key: string, name: string) =>
    apiFetch<{ collection: CollectionView }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/collections/${encodeURIComponent(key)}`,
      { method: 'PATCH', body: JSON.stringify({ name }) },
    ),

  deleteCollection: (session: Session, org: string, ws: string, key: string) =>
    apiFetch<void>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/collections/${encodeURIComponent(key)}`,
      {
        method: 'DELETE',
      },
    ),

  addField: (session: Session, org: string, ws: string, key: string, input: NewFieldInput) =>
    apiFetch<{ field: FieldView }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/collections/${encodeURIComponent(key)}/fields`,
      json(input),
    ),

  /** Only the display name changes; the field key and its physical column are for life. */
  renameField: (
    session: Session,
    org: string,
    ws: string,
    key: string,
    fieldKey: string,
    name: string,
  ) =>
    apiFetch<{ field: FieldView }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/collections/${key}/fields/${fieldKey}`,
      { method: 'PATCH', body: JSON.stringify({ name }) },
    ),

  deleteField: (session: Session, org: string, ws: string, key: string, fieldKey: string) =>
    apiFetch<void>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/collections/${encodeURIComponent(key)}/fields/${encodeURIComponent(fieldKey)}`,
      { method: 'DELETE' },
    ),

  // --- records -------------------------------------------------------------

  queryRecords: (session: Session, org: string, ws: string, key: string, query: RecordQuery) =>
    apiFetch<RecordPage>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/collections/${encodeURIComponent(key)}/records/query`,
      json(query),
    ),

  getRecord: (session: Session, org: string, ws: string, key: string, recordId: string) =>
    apiFetch<{ record: RecordViewData }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/collections/${encodeURIComponent(key)}/records/${recordId}`,
    ),

  createRecord: (
    session: Session,
    org: string,
    ws: string,
    key: string,
    values: Record<string, RecordWriteValue>,
  ) =>
    apiFetch<{ record: RecordViewData }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/collections/${encodeURIComponent(key)}/records`,
      json(values),
    ),

  updateRecord: (
    session: Session,
    org: string,
    ws: string,
    key: string,
    recordId: string,
    values: Record<string, RecordWriteValue>,
  ) =>
    apiFetch<{ record: RecordViewData }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/collections/${encodeURIComponent(key)}/records/${recordId}`,
      { method: 'PATCH', body: JSON.stringify(values) },
    ),

  deleteRecord: (session: Session, org: string, ws: string, key: string, recordId: string) =>
    apiFetch<void>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/collections/${encodeURIComponent(key)}/records/${recordId}`,
      { method: 'DELETE' },
    ),

  // --- files ---------------------------------------------------------------

  requestUpload: (
    session: Session,
    org: string,
    ws: string,
    key: string,
    fieldKey: string,
    input: { file_name: string; content_type?: string; record_id?: string },
  ) =>
    apiFetch<UploadTicket>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/collections/${encodeURIComponent(key)}/fields/${encodeURIComponent(fieldKey)}/uploads`,
      json(input),
    ),

  completeUpload: (session: Session, org: string, ws: string, fileId: string, recordId: string) =>
    apiFetch<{ file: AttachedFile }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/files/${fileId}/complete`,
      json({ record_id: recordId }),
    ),

  fileDownloadUrl: (session: Session, org: string, ws: string, fileId: string) =>
    apiFetch<{ download_url: string }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/files/${fileId}/download-url`,
    ),

  deleteFile: (session: Session, org: string, ws: string, fileId: string) =>
    apiFetch<void>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/files/${fileId}`,
      { method: 'DELETE' },
    ),

  // --- agents --------------------------------------------------------------

  listModels: (session: Session, org: string, ws: string) =>
    apiFetch<{ models: ModelOption[] }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/agents/models`,
    ),

  listAgents: (session: Session, org: string, ws: string) =>
    apiFetch<{ agents: AgentSummaryView[] }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/agents`,
    ),

  getAgent: (session: Session, org: string, ws: string, key: string) =>
    apiFetch<{ agent: AgentDetailView }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/agents/${encodeURIComponent(key)}`,
    ),

  createAgent: (
    session: Session,
    org: string,
    ws: string,
    input: { name: string; description?: string | null; instructions?: string; model?: string },
  ) =>
    apiFetch<{ agent: AgentDetailView }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/agents`,
      json(input),
    ),

  updateAgent: (
    session: Session,
    org: string,
    ws: string,
    key: string,
    input: {
      name?: string;
      description?: string | null;
      instructions?: string;
      model?: string;
      config?: Record<string, unknown>;
    },
  ) =>
    apiFetch<{ agent: AgentDetailView }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/agents/${encodeURIComponent(key)}`,
      { ...json(input), method: 'PATCH' },
    ),

  publishAgent: (session: Session, org: string, ws: string, key: string) =>
    apiFetch<{ agent: AgentDetailView }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/agents/${encodeURIComponent(key)}/publish`,
      { method: 'POST' },
    ),

  archiveAgent: (session: Session, org: string, ws: string, key: string) =>
    apiFetch<{ agent: AgentDetailView }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/agents/${encodeURIComponent(key)}/archive`,
      { method: 'POST' },
    ),

  setAgentPermissions: (
    session: Session,
    org: string,
    ws: string,
    key: string,
    grants: PermissionGrantPayload[],
  ) =>
    apiFetch<{ permissions: AgentPermissionView[] }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/agents/${encodeURIComponent(key)}/permissions`,
      { ...json({ grants }), method: 'PUT' },
    ),

  listThreads: (session: Session, org: string, ws: string, key: string) =>
    apiFetch<{ threads: AgentThreadView[] }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/agents/${encodeURIComponent(key)}/threads`,
    ),

  /**
   * The path a chat turn streams from.
   *
   * Exposed as a path rather than a method because the response must reach the browser
   * unbuffered — the route handler pipes it with `apiStream`, and building the URL in
   * two places is how they drift apart.
   */
  agentMessagesPath: (org: string, ws: string, key: string, threadId: string) =>
    `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/agents/${encodeURIComponent(key)}/threads/${encodeURIComponent(threadId)}/messages`,

  createThread: (session: Session, org: string, ws: string, key: string) =>
    apiFetch<{ thread: AgentThreadView }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/agents/${encodeURIComponent(key)}/threads`,
      json({}),
    ),

  // -------------------------------------------------------------------------
  // Workflows (Phase 4)
  // -------------------------------------------------------------------------

  listWorkflows: (session: Session, org: string, ws: string) =>
    apiFetch<{ workflows: WorkflowSummaryView[] }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/workflows`,
    ),

  getWorkflow: (session: Session, org: string, ws: string, key: string) =>
    apiFetch<{
      workflow: WorkflowSummaryView;
      versions: WorkflowVersionView[];
      triggers: WorkflowTriggerView[];
      latest_version: number | null;
      definition: unknown;
    }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/workflows/${encodeURIComponent(key)}`,
    ),

  createWorkflow: (
    session: Session,
    org: string,
    ws: string,
    input: { key: string; name: string; description?: string | null },
  ) =>
    apiFetch<{ workflow: WorkflowSummaryView }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/workflows`,
      json(input),
    ),

  saveWorkflowDraft: (
    session: Session,
    org: string,
    ws: string,
    key: string,
    definition: unknown,
  ) =>
    apiFetch<{ version: WorkflowVersionView }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/workflows/${encodeURIComponent(key)}/versions`,
      json({ definition }),
    ),

  publishWorkflow: (session: Session, org: string, ws: string, key: string, version: number) =>
    apiFetch<{ workflow: WorkflowSummaryView }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/workflows/${encodeURIComponent(key)}/publish`,
      json({ version }),
    ),

  createWorkflowTrigger: (
    session: Session,
    org: string,
    ws: string,
    key: string,
    input: { trigger_type: string; config: Record<string, unknown>; is_enabled?: boolean },
  ) =>
    apiFetch<{ trigger: WorkflowTriggerView }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/workflows/${encodeURIComponent(key)}/triggers`,
      json(input),
    ),

  deleteWorkflowTrigger: (
    session: Session,
    org: string,
    ws: string,
    key: string,
    triggerId: number,
  ) =>
    apiFetch<void>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/workflows/${encodeURIComponent(key)}/triggers/${String(triggerId)}`,
      { method: 'DELETE' },
    ),

  runWorkflow: (session: Session, org: string, ws: string, key: string) =>
    apiFetch<{ runId: number; status: string; started: boolean }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/workflows/${encodeURIComponent(key)}/run`,
      json({}),
    ),

  listWorkflowRuns: (session: Session, org: string, ws: string, workflowKey?: string) =>
    apiFetch<{ runs: WorkflowRunView[] }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/workflow-runs${workflowKey ? `?workflow_key=${encodeURIComponent(workflowKey)}` : ''}`,
    ),

  getWorkflowRun: (session: Session, org: string, ws: string, runId: string) =>
    apiFetch<WorkflowRunDetail>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/workflow-runs/${runId}`,
    ),

  listApprovals: (session: Session, org: string, ws: string, status?: string) =>
    apiFetch<{ approvals: ApprovalView[] }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/approvals${status ? `?status=${status}` : ''}`,
    ),

  decideApproval: (
    session: Session,
    org: string,
    ws: string,
    approvalId: number,
    input: { status: 'approved' | 'rejected'; note?: string },
  ) =>
    apiFetch<{ approval: ApprovalView }>(
      session,
      `/api/organisations/${org}/workspaces/${encodeURIComponent(ws)}/approvals/${String(approvalId)}/decide`,
      json(input),
    ),
};

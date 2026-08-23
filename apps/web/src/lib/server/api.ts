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
};

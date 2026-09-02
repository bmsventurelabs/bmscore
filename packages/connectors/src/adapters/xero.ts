/**
 * Xero — the reference `ConnectorAdapter`.
 *
 * This is the one adapter written before the interface was trusted, so it is where the
 * interface was *decided*. Sage, Pastel, bank feeds and payroll are each a file like
 * this one plus a registry entry plus an allowlist entry, and if any of them needs a
 * method this interface does not have, the interface was wrong rather than that
 * provider being special.
 *
 * ## Three things about Xero that shaped the interface
 *
 * 1. **A Xero connection is to a *tenant*, not to a user.** After the OAuth exchange you
 *    must call `/connections` to learn which Xero organisation the token can see, and
 *    that id goes on every subsequent request as `Xero-Tenant-Id`. That is why
 *    `StoredCredential` carries `remoteId` — and why it is not called `tenantId`, which
 *    means *our* tenant everywhere else in this codebase.
 * 2. **Access tokens last 30 minutes; refresh tokens rotate.** Every refresh returns a
 *    *new* refresh token and invalidates the old one, so a refresh that is not persisted
 *    has permanently broken the connection. `refresh` therefore returns a whole
 *    credential to be written back, never a token to be patched in.
 * 3. **Dates come back as `/Date(1234567890000+0000)/`.** Not ISO 8601. Left as the
 *    provider sent it rather than silently reinterpreted: §3 already records what
 *    happens when a date is parsed in the wrong place, and a model reading a raw string
 *    is a smaller problem than a model reading a date that is a day out.
 */
import { z } from 'zod';
import { jsonRequest, type HttpOptions } from '../http.js';
import {
  ConnectorError,
  UnknownOperationError,
  type ConnectorAdapter,
  type ConnectorDescriptor,
  type StoredCredential,
} from '../types.js';

const AUTHORIZE_URL = 'https://login.xero.com/identity/connect/authorize';
const TOKEN_URL = 'https://identity.xero.com/connect/token';
const CONNECTIONS_URL = 'https://api.xero.com/connections';
const API_BASE = 'https://api.xero.com/api.xro/2.0';

/**
 * Read-only plus one narrow write.
 *
 * Deliberately not "everything Xero offers". Each operation here is one an operations
 * agent has an actual reason to perform, and every one added is a new thing an agent can
 * be talked into doing by a customer message on a public channel. The write is contact
 * creation because it creates a record rather than moving money.
 *
 * **A Xero app does not necessarily have all of these.** Xero gates some scopes per app —
 * `accounting.transactions`, `accounting.reports.read` and `accounting.journals.read` are
 * not enabled by default on every app, and requesting one the app lacks fails the whole
 * authorisation with `invalid_scope` before the consent screen renders. So this is a
 * default, not a constant: `XERO_SCOPES` overrides it, which lets a deployment ask for
 * exactly what its own app was granted.
 *
 * `offline_access` is the one that must always be present — without a refresh token the
 * connection dies thirty minutes after it is made.
 */
export const XERO_DEFAULT_SCOPES = [
  'offline_access',
  'accounting.transactions.read',
  'accounting.contacts',
  'accounting.reports.read',
] as const;

/** Retained under the old name so nothing importing it breaks. */
export const XERO_SCOPES = XERO_DEFAULT_SCOPES;

export const xeroDescriptor: ConnectorDescriptor = {
  key: 'xero',
  label: 'Xero',
  auth: 'oauth2',
  operations: [
    {
      key: 'list_invoices',
      label: 'List invoices',
      action: 'read',
      input: z.object({
        status: z
          .enum(['DRAFT', 'SUBMITTED', 'AUTHORISED', 'PAID', 'VOIDED'])
          .optional()
          .describe('Filter to invoices in this state.'),
        contact_name: z.string().max(200).optional().describe('Filter to one contact by name.'),
        page: z.number().int().min(1).max(100).optional().describe('1-based page. 100 per page.'),
      }),
      description:
        'List invoices from Xero, most recent first. Returns invoice number, contact name, ' +
        'date, due date, status, currency and totals. Use the status filter to find unpaid ' +
        'work rather than fetching everything and filtering afterwards.',
    },
    {
      key: 'get_invoice',
      label: 'Get one invoice',
      action: 'read',
      input: z.object({
        invoice_number: z.string().min(1).max(100).describe('The invoice number, e.g. INV-0042.'),
      }),
      description:
        'Fetch one Xero invoice by its invoice number, including its line items. Use this ' +
        'after list_invoices when a question is about a specific invoice.',
    },
    {
      key: 'list_contacts',
      label: 'List contacts',
      action: 'read',
      input: z.object({
        search: z.string().max(200).optional().describe('Match against contact name.'),
        page: z.number().int().min(1).max(100).optional(),
      }),
      description:
        'List contacts (customers and suppliers) from Xero with their name, email and ' +
        'outstanding balance.',
    },
    {
      key: 'create_contact',
      label: 'Create a contact',
      action: 'write',
      input: z.object({
        name: z.string().min(1).max(200).describe('Contact name. Must be unique in Xero.'),
        email: z.string().email().optional(),
        phone: z.string().max(50).optional(),
      }),
      description:
        'Create a new contact in Xero. Xero rejects a duplicate name, so check with ' +
        'list_contacts first. This writes to the customer accounting system.',
    },
  ],
};

export interface XeroAdapterOptions extends HttpOptions {
  clientId: string;
  clientSecret: string;
  /** Overrides `XERO_DEFAULT_SCOPES` where the app was granted a different set. */
  scopes?: readonly string[];
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
}

/** Xero's `/connections` response: one entry per Xero organisation the token can see. */
interface ConnectionEntry {
  tenantId: string;
  tenantName?: string;
}

export class XeroAdapter implements ConnectorAdapter {
  readonly descriptor = xeroDescriptor;

  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly scopes: readonly string[];
  private readonly http: HttpOptions;

  constructor(options: XeroAdapterOptions) {
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.scopes = options.scopes?.length ? options.scopes : XERO_DEFAULT_SCOPES;
    this.http = {
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    };
  }

  authorizeUrl(state: string, redirectUri: string): string {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: this.clientId,
      redirect_uri: redirectUri,
      scope: this.scopes.join(' '),
      state,
    });
    return `${AUTHORIZE_URL}?${params.toString()}`;
  }

  async exchangeCode(code: string, redirectUri: string): Promise<StoredCredential> {
    const token = await jsonRequest<TokenResponse>(
      {
        method: 'POST',
        url: TOKEN_URL,
        headers: { authorization: this.basicAuth() },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
        }).toString(),
      },
      this.http,
    );

    const credential = this.toCredential(token);

    // The token alone is not usable: every API call needs `Xero-Tenant-Id`, and the only
    // way to learn it is to ask. Doing it here means a stored credential is always
    // complete, rather than every call site having to handle a half-connected state.
    const connections = await jsonRequest<ConnectionEntry[]>(
      {
        method: 'GET',
        url: CONNECTIONS_URL,
        headers: { authorization: `Bearer ${credential.accessToken}` },
      },
      this.http,
    );

    const first = connections[0];
    if (!first) {
      throw new ConnectorError(
        'Xero authorised the connection but returned no organisations. The account may have ' +
          'no Xero organisation, or consent may have been granted without selecting one.',
        false,
      );
    }

    return {
      ...credential,
      remoteId: first.tenantId,
      ...(first.tenantName ? { extra: { organisationName: first.tenantName } } : {}),
    };
  }

  /**
   * Exchanges the refresh token for a new pair.
   *
   * Xero rotates the refresh token on every use and invalidates the previous one, so the
   * result of this call **must** be persisted before the next request goes out. A caller
   * that refreshes and then fails to write has disconnected the tenant permanently, and
   * the symptom appears an hour later as an unexplained 400.
   */
  async refresh(credential: StoredCredential): Promise<StoredCredential> {
    if (!credential.refreshToken) {
      throw new ConnectorError(
        'This Xero credential has no refresh token; reconnect required',
        false,
      );
    }

    const token = await jsonRequest<TokenResponse>(
      {
        method: 'POST',
        url: TOKEN_URL,
        headers: { authorization: this.basicAuth() },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: credential.refreshToken,
        }).toString(),
      },
      this.http,
    );

    return {
      ...this.toCredential(token),
      // Carried forward: a refresh does not re-report the connection.
      ...(credential.remoteId ? { remoteId: credential.remoteId } : {}),
      ...(credential.extra ? { extra: credential.extra } : {}),
    };
  }

  async call(op: string, args: unknown, credential: StoredCredential): Promise<unknown> {
    switch (op) {
      case 'list_invoices':
        return this.listInvoices(args, credential);
      case 'get_invoice':
        return this.getInvoice(args, credential);
      case 'list_contacts':
        return this.listContacts(args, credential);
      case 'create_contact':
        return this.createContact(args, credential);
      default:
        throw new UnknownOperationError('xero', op);
    }
  }

  // ---------------------------------------------------------------------
  // Operations
  // ---------------------------------------------------------------------

  private async listInvoices(args: unknown, credential: StoredCredential): Promise<unknown> {
    const input = this.parse('list_invoices', args);
    const params = new URLSearchParams({ order: 'Date DESC' });
    if (input.page) params.set('page', String(input.page));
    if (input.status) params.set('Statuses', input.status);
    if (input.contact_name) {
      // Xero's `where` is its own expression language, and the value is interpolated into
      // it. Quotes are stripped rather than escaped: there is no documented escape, and a
      // name with a quote in it is far rarer than an injected predicate would be damaging.
      params.set('where', `Contact.Name=="${input.contact_name.replace(/"/g, '')}"`);
    }

    const body = await this.get<{ Invoices?: unknown[] }>(
      `${API_BASE}/Invoices?${params.toString()}`,
      credential,
    );
    return { invoices: body.Invoices ?? [] };
  }

  private async getInvoice(args: unknown, credential: StoredCredential): Promise<unknown> {
    const input = this.parse('get_invoice', args);
    const params = new URLSearchParams({
      where: `InvoiceNumber=="${input.invoice_number.replace(/"/g, '')}"`,
    });
    const body = await this.get<{ Invoices?: unknown[] }>(
      `${API_BASE}/Invoices?${params.toString()}`,
      credential,
    );
    const invoice = body.Invoices?.[0];
    if (!invoice) {
      throw new ConnectorError(`No Xero invoice numbered "${input.invoice_number}"`, false, 404);
    }
    return { invoice };
  }

  private async listContacts(args: unknown, credential: StoredCredential): Promise<unknown> {
    const input = this.parse('list_contacts', args);
    const params = new URLSearchParams();
    if (input.page) params.set('page', String(input.page));
    if (input.search) params.set('searchTerm', input.search);

    const query = params.toString();
    const body = await this.get<{ Contacts?: unknown[] }>(
      `${API_BASE}/Contacts${query ? `?${query}` : ''}`,
      credential,
    );
    return { contacts: body.Contacts ?? [] };
  }

  private async createContact(args: unknown, credential: StoredCredential): Promise<unknown> {
    const input = this.parse('create_contact', args);
    const body = await jsonRequest<{ Contacts?: unknown[] }>(
      {
        method: 'POST',
        url: `${API_BASE}/Contacts`,
        headers: this.authHeaders(credential),
        body: {
          Contacts: [
            {
              Name: input.name,
              ...(input.email ? { EmailAddress: input.email } : {}),
              ...(input.phone
                ? { Phones: [{ PhoneType: 'DEFAULT', PhoneNumber: input.phone }] }
                : {}),
            },
          ],
        },
      },
      this.http,
    );
    return { contact: body.Contacts?.[0] ?? null };
  }

  // ---------------------------------------------------------------------
  // Plumbing
  // ---------------------------------------------------------------------

  /**
   * Validates arguments against the descriptor's own schema.
   *
   * The schema is read from the descriptor rather than restated here, so the shape the
   * model is shown and the shape that is enforced cannot drift apart. A model that
   * invents an argument is refused before anything leaves the VPC.
   */
  private parse<K extends string>(op: K, args: unknown) {
    const operation = this.descriptor.operations.find((entry) => entry.key === op);
    if (!operation) throw new UnknownOperationError('xero', op);

    const result = operation.input.safeParse(args ?? {});
    if (!result.success) {
      throw new ConnectorError(
        `Invalid arguments for xero.${op}: ${result.error.issues
          .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
          .join('; ')}`,
        false,
        400,
      );
    }
    // The descriptor types `input` as an unrefined `ZodType`, so this is the one place
    // the concrete argument shapes are reasserted. Each operation reads only fields it
    // declared, and the schema above is what guarantees they are there.
    return result.data as {
      status?: string;
      contact_name?: string;
      page?: number;
      invoice_number: string;
      search?: string;
      name: string;
      email?: string;
      phone?: string;
    };
  }

  private get<T>(url: string, credential: StoredCredential): Promise<T> {
    return jsonRequest<T>({ method: 'GET', url, headers: this.authHeaders(credential) }, this.http);
  }

  private authHeaders(credential: StoredCredential): Record<string, string> {
    if (!credential.remoteId) {
      throw new ConnectorError(
        'This Xero credential names no organisation; reconnect required',
        false,
      );
    }
    return {
      authorization: `Bearer ${credential.accessToken}`,
      'Xero-Tenant-Id': credential.remoteId,
    };
  }

  private basicAuth(): string {
    return `Basic ${Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64')}`;
  }

  private toCredential(token: TokenResponse): StoredCredential {
    return {
      accessToken: token.access_token,
      ...(token.refresh_token ? { refreshToken: token.refresh_token } : {}),
      // 60 s of slack, so a call started just before expiry does not race it.
      ...(token.expires_in ? { expiresAt: Date.now() + (token.expires_in - 60) * 1000 } : {}),
    };
  }
}

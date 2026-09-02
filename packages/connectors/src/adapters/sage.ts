/**
 * Sage Accounting — the second connector, and the evidence that the interface holds.
 *
 * Xero decided the shape of `ConnectorAdapter`; this is the test of whether that shape was
 * a description or a guess. It is one file, one registry entry and one allowlist entry, and
 * it needed no change to the interface — including in the two places Sage genuinely differs
 * from Xero:
 *
 *   - **No `/connections` step.** Sage's token response carries `requested_by_id` and the
 *     business is implied by the token, so `exchangeCode` is a single call where Xero needs
 *     two. `remoteId` is still populated, from a different place.
 *   - **The refresh token does not rotate.** Xero invalidates the old one on every use;
 *     Sage returns a new pair but the old refresh token stays valid until expiry. `refresh`
 *     still returns a whole credential, because the *interface* should not encode which
 *     provider happens to be stricter.
 *
 * That second point is worth stating: the interface takes the stricter contract everywhere,
 * so a caller written against Xero is correct for Sage, and never the reverse.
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

const AUTHORIZE_URL = 'https://www.sageone.com/oauth2/auth/central';
const TOKEN_URL = 'https://oauth.accounting.sage.com/token';
const API_BASE = 'https://api.accounting.sage.com/v3.1';

export const SAGE_SCOPES = ['full_access'] as const;

export const sageDescriptor: ConnectorDescriptor = {
  key: 'sage',
  label: 'Sage Accounting',
  auth: 'oauth2',
  operations: [
    {
      key: 'list_invoices',
      label: 'List sales invoices',
      action: 'read',
      input: z.object({
        status: z.enum(['DRAFT', 'UNPAID', 'PART_PAID', 'PAID', 'VOID']).optional(),
        page: z.number().int().min(1).max(100).optional(),
      }),
      description:
        'List sales invoices from Sage Accounting, most recent first, with the contact ' +
        'name, date, due date, status and totals. Filter by status rather than fetching ' +
        'everything and filtering afterwards.',
    },
    {
      key: 'get_invoice',
      label: 'Get one sales invoice',
      action: 'read',
      input: z.object({
        invoice_number: z.string().min(1).max(100),
      }),
      description:
        'Fetch one Sage sales invoice by its displayed invoice number, including line items.',
    },
    {
      key: 'list_contacts',
      label: 'List contacts',
      action: 'read',
      input: z.object({
        search: z.string().max(200).optional(),
        page: z.number().int().min(1).max(100).optional(),
      }),
      description: 'List customers and suppliers from Sage with their name, email and balance.',
    },
  ],
};

export interface SageAdapterOptions extends HttpOptions {
  clientId: string;
  clientSecret: string;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  requested_by_id?: string;
}

export class SageAdapter implements ConnectorAdapter {
  readonly descriptor = sageDescriptor;

  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly http: HttpOptions;

  constructor(options: SageAdapterOptions) {
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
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
      scope: SAGE_SCOPES.join(' '),
      state,
      // Sage's country parameter is required and affects which regional dataset the
      // consent screen offers. South Africa, matching the platform's own region.
      country: 'za',
    });
    return `${AUTHORIZE_URL}?${params.toString()}`;
  }

  async exchangeCode(code: string, redirectUri: string): Promise<StoredCredential> {
    const token = await jsonRequest<TokenResponse>(
      {
        method: 'POST',
        url: TOKEN_URL,
        body: new URLSearchParams({
          client_id: this.clientId,
          client_secret: this.clientSecret,
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
        }).toString(),
      },
      this.http,
    );
    // One call, not two: Sage implies the business from the token. Xero needs a second
    // round trip to `/connections` for the same fact.
    return this.toCredential(token);
  }

  async refresh(credential: StoredCredential): Promise<StoredCredential> {
    if (!credential.refreshToken) {
      throw new ConnectorError(
        'This Sage credential has no refresh token; reconnect required',
        false,
      );
    }
    const token = await jsonRequest<TokenResponse>(
      {
        method: 'POST',
        url: TOKEN_URL,
        body: new URLSearchParams({
          client_id: this.clientId,
          client_secret: this.clientSecret,
          grant_type: 'refresh_token',
          refresh_token: credential.refreshToken,
        }).toString(),
      },
      this.http,
    );
    return {
      ...this.toCredential(token),
      ...(credential.remoteId ? { remoteId: credential.remoteId } : {}),
    };
  }

  async call(op: string, args: unknown, credential: StoredCredential): Promise<unknown> {
    switch (op) {
      case 'list_invoices': {
        const input = this.parse(op, args);
        const params = new URLSearchParams({ sort_direction: 'desc' });
        if (input.page) params.set('page', String(input.page));
        if (input.status) params.set('status_id', input.status.toLowerCase());
        return { invoices: await this.get(`/sales_invoices?${params.toString()}`, credential) };
      }
      case 'get_invoice': {
        const input = this.parse(op, args);
        const params = new URLSearchParams({ search: input.invoice_number });
        const found = (await this.get(`/sales_invoices?${params.toString()}`, credential)) as {
          $items?: unknown[];
        };
        const invoice = found.$items?.[0];
        if (!invoice) {
          throw new ConnectorError(
            `No Sage invoice numbered "${input.invoice_number}"`,
            false,
            404,
          );
        }
        return { invoice };
      }
      case 'list_contacts': {
        const input = this.parse(op, args);
        const params = new URLSearchParams();
        if (input.page) params.set('page', String(input.page));
        if (input.search) params.set('search', input.search);
        const query = params.toString();
        return { contacts: await this.get(`/contacts${query ? `?${query}` : ''}`, credential) };
      }
      default:
        throw new UnknownOperationError('sage', op);
    }
  }

  /** Reads the schema from the descriptor, so what the model is shown is what is enforced. */
  private parse(op: string, args: unknown) {
    const operation = this.descriptor.operations.find((entry) => entry.key === op);
    if (!operation) throw new UnknownOperationError('sage', op);

    const result = operation.input.safeParse(args ?? {});
    if (!result.success) {
      throw new ConnectorError(
        `Invalid arguments for sage.${op}: ${result.error.issues
          .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
          .join('; ')}`,
        false,
        400,
      );
    }
    return result.data as {
      status?: string;
      page?: number;
      invoice_number: string;
      search?: string;
    };
  }

  private get(path: string, credential: StoredCredential): Promise<unknown> {
    return jsonRequest(
      {
        method: 'GET',
        url: `${API_BASE}${path}`,
        headers: { authorization: `Bearer ${credential.accessToken}` },
      },
      this.http,
    );
  }

  private toCredential(token: TokenResponse): StoredCredential {
    return {
      accessToken: token.access_token,
      ...(token.refresh_token ? { refreshToken: token.refresh_token } : {}),
      ...(token.expires_in ? { expiresAt: Date.now() + (token.expires_in - 60) * 1000 } : {}),
      ...(token.requested_by_id ? { remoteId: token.requested_by_id } : {}),
    };
  }
}

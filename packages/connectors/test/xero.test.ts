/**
 * The Xero adapter, driven against an injected `fetch`.
 *
 * `fetchImpl` exists for this. The alternative — a live sandbox in CI — makes the suite
 * depend on a third party's uptime and on a credential nobody can commit, so the calls
 * are recorded here and the live proof is done by hand once (see the roadmap's Stage 14
 * verification note).
 *
 * What is actually asserted is the shape of the *contract*, because that is what breaks
 * silently: the tenant header, the token rotation, and the retryable/not classification.
 */
import { describe, expect, it } from 'vitest';
import { XeroAdapter } from '../src/adapters/xero.js';
import { ConnectorError, type StoredCredential } from '../src/types.js';

interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

function recorder(responses: { status: number; body: string }[]) {
  const calls: Recorded[] = [];
  const fetchImpl = ((url: string, init: RequestInit) => {
    calls.push({
      url: String(url),
      method: init.method ?? 'GET',
      headers: init.headers as Record<string, string>,
      ...(typeof init.body === 'string' ? { body: init.body } : {}),
    });
    const next = responses.shift() ?? { status: 200, body: '{}' };
    return Promise.resolve(
      new Response(next.body, {
        status: next.status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

function adapterWith(fetchImpl: typeof fetch): XeroAdapter {
  return new XeroAdapter({ clientId: 'cid', clientSecret: 'secret', fetchImpl });
}

const connected: StoredCredential = { accessToken: 'tok', remoteId: 'xero-tenant-1' };

describe('authorizeUrl', () => {
  it('carries the state and the redirect back verbatim', () => {
    const url = new URL(
      adapterWith(recorder([]).fetchImpl).authorizeUrl('st4te', 'https://app/cb'),
    );
    expect(url.origin + url.pathname).toBe('https://login.xero.com/identity/connect/authorize');
    expect(url.searchParams.get('state')).toBe('st4te');
    expect(url.searchParams.get('redirect_uri')).toBe('https://app/cb');
    expect(url.searchParams.get('scope')).toContain('offline_access');
  });
});

describe('exchangeCode', () => {
  /**
   * A Xero token alone is unusable — every API call needs `Xero-Tenant-Id`, and the only
   * way to learn it is `/connections`. Resolving it during the exchange is what makes a
   * stored credential always complete; skipping it would push a half-connected state onto
   * every call site.
   */
  it('resolves the Xero organisation and stores it as remoteId', async () => {
    const { calls, fetchImpl } = recorder([
      {
        status: 200,
        body: JSON.stringify({ access_token: 'a', refresh_token: 'r', expires_in: 1800 }),
      },
      { status: 200, body: JSON.stringify([{ tenantId: 'org-1', tenantName: 'Demo Co' }]) },
    ]);

    const credential = await adapterWith(fetchImpl).exchangeCode('code', 'https://app/cb');

    expect(credential.remoteId).toBe('org-1');
    expect(credential.extra?.organisationName).toBe('Demo Co');
    expect(credential.refreshToken).toBe('r');
    // 60 seconds of slack, so a call started just before expiry does not race it.
    expect(credential.expiresAt).toBeLessThanOrEqual(Date.now() + 1800 * 1000);
    expect(calls[0]?.headers.authorization).toBe(
      `Basic ${Buffer.from('cid:secret').toString('base64')}`,
    );
    expect(calls[1]?.url).toBe('https://api.xero.com/connections');
  });

  it('refuses a consent that selected no organisation', async () => {
    const { fetchImpl } = recorder([
      { status: 200, body: JSON.stringify({ access_token: 'a' }) },
      { status: 200, body: '[]' },
    ]);
    await expect(adapterWith(fetchImpl).exchangeCode('code', 'https://app/cb')).rejects.toThrow(
      /returned no organisations/,
    );
  });
});

describe('refresh', () => {
  /**
   * Xero rotates the refresh token on every use and invalidates the previous one. The
   * result therefore has to be a *whole* credential to be written back — a token to patch
   * in would invite a caller to keep the old refresh token, which is already dead.
   */
  it('returns a complete credential carrying the organisation forward', async () => {
    const { fetchImpl } = recorder([
      {
        status: 200,
        body: JSON.stringify({ access_token: 'a2', refresh_token: 'r2', expires_in: 1800 }),
      },
    ]);

    const next = await adapterWith(fetchImpl).refresh({
      accessToken: 'old',
      refreshToken: 'r1',
      remoteId: 'org-1',
      extra: { organisationName: 'Demo Co' },
    });

    expect(next).toMatchObject({
      accessToken: 'a2',
      refreshToken: 'r2',
      remoteId: 'org-1',
      extra: { organisationName: 'Demo Co' },
    });
  });

  it('refuses a credential with no refresh token rather than silently failing later', async () => {
    await expect(adapterWith(recorder([]).fetchImpl).refresh({ accessToken: 'a' })).rejects.toThrow(
      /reconnect required/,
    );
  });
});

describe('call', () => {
  it('sends the tenant header on every request', async () => {
    const { calls, fetchImpl } = recorder([
      { status: 200, body: JSON.stringify({ Invoices: [{ InvoiceNumber: 'INV-1' }] }) },
    ]);
    const result = (await adapterWith(fetchImpl).call(
      'list_invoices',
      { status: 'PAID' },
      connected,
    )) as {
      invoices: unknown[];
    };

    expect(result.invoices).toHaveLength(1);
    expect(calls[0]?.headers['Xero-Tenant-Id']).toBe('xero-tenant-1');
    expect(calls[0]?.url).toContain('Statuses=PAID');
  });

  it('refuses a credential that names no organisation', async () => {
    await expect(
      adapterWith(recorder([]).fetchImpl).call('list_invoices', {}, { accessToken: 'a' }),
    ).rejects.toThrow(/names no organisation/);
  });

  it('validates arguments against the descriptor before anything leaves', async () => {
    const { calls, fetchImpl } = recorder([{ status: 200, body: '{}' }]);
    await expect(
      adapterWith(fetchImpl).call('list_invoices', { status: 'NOT_A_STATUS' }, connected),
    ).rejects.toThrow(/Invalid arguments for xero.list_invoices/);
    // The point: nothing was sent.
    expect(calls).toHaveLength(0);
  });

  it('refuses an operation the descriptor does not declare', async () => {
    await expect(
      adapterWith(recorder([]).fetchImpl).call('drop_ledger', {}, connected),
    ).rejects.toThrow(/no operation "drop_ledger"/);
  });

  /**
   * The classification the caller acts on. 429 and 5xx resolve on their own; other 4xx
   * will not, and retrying one forever is how a rate-limit backoff becomes an outage.
   */
  it.each([
    [429, true],
    [503, true],
    [500, true],
    [400, false],
    [403, false],
    [404, false],
  ])('classifies %i as retryable=%s', async (status, retryable) => {
    const { fetchImpl } = recorder([{ status, body: '{"Message":"nope"}' }]);
    try {
      await adapterWith(fetchImpl).call('list_invoices', {}, connected);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(ConnectorError);
      expect((error as ConnectorError).retryable).toBe(retryable);
    }
  });

  it('treats a network failure as retryable', async () => {
    const fetchImpl = (() => Promise.reject(new Error('ECONNRESET'))) as unknown as typeof fetch;
    try {
      await adapterWith(fetchImpl).call('list_invoices', {}, connected);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as ConnectorError).retryable).toBe(true);
    }
  });

  /**
   * Xero's `where` is its own expression language and the value is interpolated into it.
   * A quote in a contact name must not be able to close the predicate.
   */
  it('cannot have its where-clause closed by a quoted contact name', async () => {
    const { calls, fetchImpl } = recorder([{ status: 200, body: '{"Invoices":[]}' }]);
    await adapterWith(fetchImpl).call(
      'list_invoices',
      { contact_name: 'Acme" OR Type=="ACCPAY' },
      connected,
    );
    const where = new URL(calls[0]?.url ?? '').searchParams.get('where') ?? '';
    expect(where).toBe('Contact.Name=="Acme OR Type==ACCPAY"');
    expect(where.match(/"/g)).toHaveLength(2);
  });
});

/**
 * Tenant database credentials, fetched from Secrets Manager and cached with a short
 * bounded TTL.
 *
 * plan.md §11 is explicit on both halves of this (lines 526-527): "secrets cached for
 * short bounded TTL" and "never fetch Secrets Manager on every SQL statement". A
 * per-statement fetch would add a network round trip to every query and would burn
 * through Secrets Manager rate limits under load; an unbounded cache would keep
 * serving revoked credentials after a rotation.
 */
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { LRUCache } from 'lru-cache';
import { numberEnv, optionalEnv } from '@bmscore/shared';
import { z } from 'zod';

export interface TenantCredentials {
  username: string;
  password: string;
  /** Present on RDS-managed secrets; we prefer the registry's endpoint over it. */
  host?: string;
  port?: number;
  dbname?: string;
}

/** Shape AWS writes for an RDS-managed master secret, and what we write ourselves. */
const SecretPayloadSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
  host: z.string().min(1).optional(),
  port: z.coerce.number().int().positive().optional(),
  dbname: z.string().min(1).optional(),
});

export interface CredentialsProvider {
  get(secretRef: string): Promise<TenantCredentials>;
  /** Drops a cached entry so the next call re-reads — used after an auth failure. */
  invalidate(secretRef: string): void;
}

/** Development secret references take the form `local://<username>:<password>`. */
export const LOCAL_SECRET_SCHEME = 'local://';

export interface SecretsManagerCredentialsProviderOptions {
  client?: SecretsManagerClient;
  /** Default 300s. Short enough to pick up a rotation, long enough to be effectively free. */
  ttlMs?: number;
  maxEntries?: number;
  region?: string;
}

export class SecretsManagerCredentialsProvider implements CredentialsProvider {
  private readonly client: SecretsManagerClient;
  private readonly cache: LRUCache<string, TenantCredentials>;

  constructor(options: SecretsManagerCredentialsProviderOptions = {}) {
    this.client =
      options.client ??
      new SecretsManagerClient({
        region: options.region ?? optionalEnv('AWS_REGION', 'af-south-1'),
      });

    this.cache = new LRUCache<string, TenantCredentials>({
      max: options.maxEntries ?? numberEnv('TENANT_SECRET_CACHE_MAX', 500),
      ttl: options.ttlMs ?? numberEnv('TENANT_SECRET_CACHE_TTL_MS', 300_000),
      // A tenant whose pool is idle should not keep its credentials resident forever.
      updateAgeOnGet: false,
    });
  }

  async get(secretRef: string): Promise<TenantCredentials> {
    const cached = this.cache.get(secretRef);
    if (cached) return cached;

    const credentials = await this.fetch(secretRef);
    this.cache.set(secretRef, credentials);
    return credentials;
  }

  invalidate(secretRef: string): void {
    this.cache.delete(secretRef);
  }

  private async fetch(secretRef: string): Promise<TenantCredentials> {
    if (secretRef.startsWith(LOCAL_SECRET_SCHEME)) {
      return parseLocalSecretRef(secretRef);
    }

    const result = await this.client.send(new GetSecretValueCommand({ SecretId: secretRef }));
    if (!result.SecretString) {
      throw new Error(`Secret ${secretRef} has no string value`);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(result.SecretString);
    } catch {
      throw new Error(`Secret ${secretRef} is not valid JSON`);
    }

    return SecretPayloadSchema.parse(payload);
  }
}

/**
 * `local://user:password` — used by the development seeder so local Postgres works
 * through the identical code path, with no Secrets Manager call and no AWS account.
 */
export function parseLocalSecretRef(secretRef: string): TenantCredentials {
  const raw = secretRef.slice(LOCAL_SECRET_SCHEME.length);
  const separator = raw.indexOf(':');
  if (separator === -1) {
    throw new Error(`Invalid local secret reference: expected ${LOCAL_SECRET_SCHEME}user:password`);
  }
  return {
    username: decodeURIComponent(raw.slice(0, separator)),
    password: decodeURIComponent(raw.slice(separator + 1)),
  };
}

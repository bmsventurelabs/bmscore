/**
 * Development-only token issuer and verifier.
 *
 * plan.md §53 requires picking the *simplest* local strategy that still gives
 * meaningful integration testing. Emulating Cognito is not worth it; instead this
 * shim issues locally-signed tokens with the same claim shape Cognito produces, so
 * the surrounding code — the Fastify auth plugin, the membership lookup, the tenant
 * resolver — is byte-for-byte the same code path in development and production.
 * Only the signing authority differs.
 *
 * Safety: construction hard-fails unless the process is explicitly in local mode.
 * A production container that somehow reached this file cannot accidentally accept
 * self-signed tokens.
 */
import { SignJWT, jwtVerify, generateKeyPair, exportJWK, importJWK, type JWK } from 'jose';
import { UnauthorizedError, isLocalMode } from '@bmscore/shared';
import type { AuthenticatedUser, TokenVerifier } from './types.js';

const ALGORITHM = 'RS256';
export const DEV_ISSUER = 'https://local.bmscore.invalid/dev-user-pool';
export const DEV_CLIENT_ID = 'local-dev-client';

function assertLocalMode(env: NodeJS.ProcessEnv): void {
  if (!isLocalMode(env) || env.BMSCORE_ALLOW_DEV_AUTH !== 'true') {
    throw new Error(
      'Development JWT shim requires BMSCORE_RUNTIME_MODE=local and BMSCORE_ALLOW_DEV_AUTH=true. ' +
        'It must never be enabled outside local development.',
    );
  }
}

export interface DevKeyPair {
  privateJwk: JWK;
  publicJwk: JWK;
}

export async function generateDevKeyPair(): Promise<DevKeyPair> {
  const { privateKey, publicKey } = await generateKeyPair(ALGORITHM, { extractable: true });
  return { privateJwk: await exportJWK(privateKey), publicJwk: await exportJWK(publicKey) };
}

export interface DevTokenClaims {
  userId: string;
  email?: string;
  expiresIn?: string;
}

export class DevTokenIssuer {
  constructor(
    private readonly keys: DevKeyPair,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    assertLocalMode(env);
  }

  /** Mirrors the claim set of a Cognito *access* token. */
  async issue(claims: DevTokenClaims): Promise<string> {
    const privateKey = await importJWK(this.keys.privateJwk, ALGORITHM);
    return new SignJWT({
      token_use: 'access',
      client_id: DEV_CLIENT_ID,
      scope: 'aws.cognito.signin.user.admin',
      username: claims.userId,
      ...(claims.email ? { email: claims.email, email_verified: true } : {}),
    })
      .setProtectedHeader({ alg: ALGORITHM })
      .setIssuer(DEV_ISSUER)
      .setSubject(claims.userId)
      .setIssuedAt()
      .setExpirationTime(claims.expiresIn ?? '12h')
      .sign(privateKey);
  }
}

export class DevTokenVerifier implements TokenVerifier {
  constructor(
    private readonly publicJwk: JWK,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    assertLocalMode(env);
  }

  async verify(token: string): Promise<AuthenticatedUser> {
    try {
      const publicKey = await importJWK(this.publicJwk, ALGORITHM);
      const { payload } = await jwtVerify(token, publicKey, {
        issuer: DEV_ISSUER,
        algorithms: [ALGORITHM],
      });

      // Check `token_use` explicitly — the production verifier does, and the shim
      // must not be laxer than what it stands in for.
      if (payload.token_use !== 'access') {
        throw new Error(`unexpected token_use: ${String(payload.token_use)}`);
      }
      if (!payload.sub) throw new Error('token has no subject');

      return {
        userId: payload.sub,
        email: typeof payload.email === 'string' ? payload.email : undefined,
        emailVerified: payload.email_verified === true,
      };
    } catch (error) {
      throw new UnauthorizedError('Invalid or expired token', {
        reason: (error as Error).message,
      });
    }
  }
}

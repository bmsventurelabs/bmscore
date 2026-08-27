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
import type { CognitoUserProfile, UserProfileClient } from './user-profile-client.js';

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

/**
 * Stands in for Cognito's self-service profile API when there is no Cognito.
 *
 * Local development has no user pool at all — that is the whole point of the shim above
 * — so `CognitoUserProfileClient` fails every call with a 401 that reads like an expired
 * token and is nothing of the sort. Without this, `PATCH /api/me` cannot set a display
 * name locally, which makes the one route Stage 5's profile screen is built on
 * untestable outside AWS.
 *
 * What it stands in for, it drops: **the display name is written only to the
 * projection**, because locally the projection is the only store there is. That is a
 * real difference from production, where Cognito is the source of truth and the
 * projection follows it — so a local run cannot prove the ordering in `PATCH /api/me`.
 * The route test does that instead, with a stub that records both writes.
 *
 * Same safety as the rest of this file: construction hard-fails outside local mode, so
 * a deployed task cannot silently stop writing to Cognito.
 */
export class DevUserProfileClient implements UserProfileClient {
  constructor(
    private readonly publicJwk: JWK,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    assertLocalMode(env);
  }

  /**
   * The token's own claims, verified again rather than merely decoded.
   *
   * The auth plugin has already verified this exact token before any handler runs, so
   * re-verifying proves nothing new — but it costs a signature check and means this
   * class cannot be turned into a "decode any JWT" helper by a later caller who does
   * not know that.
   */
  async getProfile(accessToken: string): Promise<CognitoUserProfile> {
    const user = await new DevTokenVerifier(this.publicJwk).verify(accessToken);
    return {
      userId: user.userId,
      ...(user.email ? { email: user.email } : {}),
      // A dev token carries no `name` claim, so there is never a display name to
      // recover here — locally, the projection is where a name comes from.
    };
  }

  /** A no-op. The route writes the projection immediately afterwards, which is the store. */
  async setDisplayName(): Promise<void> {
    return Promise.resolve();
  }
}

/**
 * Cognito JWT verification (plan.md §8, lines 356-366).
 *
 * Uses `aws-jwt-verify`, AWS's own library, rather than hand-rolling JWKS handling.
 * It checks signature, issuer, expiry, `token_use` and audience together and caches
 * the JWKS — the exact list plan.md enumerates, and the part of authentication
 * least worth improvising.
 */
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import { UnauthorizedError, requireEnv, optionalEnv } from '@bmscore/shared';
import type { AuthenticatedUser, TokenVerifier } from './types.js';

export interface CognitoVerifierOptions {
  userPoolId: string;
  clientId: string;
  /**
   * `access` tokens carry scopes and are the correct choice for authorising API
   * calls; `id` tokens carry profile claims and are meant for the client. We accept
   * access tokens so a leaked id token cannot be replayed against the API.
   */
  tokenUse?: 'access' | 'id';
}

export class CognitoTokenVerifier implements TokenVerifier {
  private readonly verifier: ReturnType<typeof CognitoJwtVerifier.create>;

  constructor(options: CognitoVerifierOptions) {
    this.verifier = CognitoJwtVerifier.create({
      userPoolId: options.userPoolId,
      clientId: options.clientId,
      tokenUse: options.tokenUse ?? 'access',
    });
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): CognitoTokenVerifier {
    return new CognitoTokenVerifier({
      userPoolId: requireEnv('COGNITO_USER_POOL_ID', env),
      clientId: requireEnv('COGNITO_CLIENT_ID', env),
      tokenUse: optionalEnv('COGNITO_TOKEN_USE', 'access', env) === 'id' ? 'id' : 'access',
    });
  }

  /** Fetches and caches the JWKS ahead of first use, so no request pays for it. */
  async warmUp(): Promise<void> {
    await this.verifier.hydrate();
  }

  async verify(token: string): Promise<AuthenticatedUser> {
    let payload: Awaited<ReturnType<typeof this.verifier.verify>>;
    try {
      payload = await this.verifier.verify(token);
    } catch (error) {
      // Never surface the library's reason to the caller — it distinguishes expired
      // from malformed from wrong-audience, which is free reconnaissance.
      throw new UnauthorizedError('Invalid or expired token', {
        reason: (error as Error).message,
      });
    }

    const userId = payload.sub;
    if (!userId) throw new UnauthorizedError('Token has no subject');

    return {
      userId,
      email: typeof payload.email === 'string' ? payload.email : undefined,
      emailVerified: payload.email_verified === true,
    };
  }
}

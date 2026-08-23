/**
 * Authenticated caller identity.
 *
 * Note what is *not* here: no organisation, no tenant, no role. A verified token
 * proves who someone is, never what they may reach — that judgement belongs solely
 * to the tenant runtime resolver (plan.md line 328).
 */
export interface AuthenticatedUser {
  /** Cognito `sub` — the stable user identifier used as the memberships partition key. */
  userId: string;
  email?: string;
  emailVerified?: boolean;
}

export interface TokenVerifier {
  verify(token: string): Promise<AuthenticatedUser>;
}

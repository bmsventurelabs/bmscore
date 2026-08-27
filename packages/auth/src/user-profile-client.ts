/**
 * Self-service Cognito profile operations.
 *
 * Every call here is authorised by **the caller's own access token**, never by the
 * task's IAM identity. `GetUser` and `UpdateUserAttributes` are the token-authorised
 * halves of the Cognito API — the ones that take an `AccessToken` parameter — so the
 * API task needs no `cognito-idp:AdminGetUser`, no `AdminUpdateUserAttributes`, and no
 * `ListUsers`. That is the whole point: an API task holding admin powers over the user
 * pool could read and rewrite any account on the platform, and a bug in one route would
 * be worth as much to an attacker as the pool itself.
 *
 * The consequence is a boundary, not just a smaller policy: this client can only ever
 * act on whoever presented the token. There is no argument it could be given that would
 * make it touch a different user.
 *
 * Reachable from inside the VPC because `NetworkStack` already provisions the
 * `CognitoIdp` interface endpoint — so this needs no NAT gateway and §1.9 is untouched.
 */
import {
  CognitoIdentityProviderClient,
  GetUserCommand,
  UpdateUserAttributesCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { UnauthorizedError, optionalEnv } from '@bmscore/shared';

/** What Cognito holds about a person, as far as the platform cares. */
export interface CognitoUserProfile {
  userId: string;
  email?: string;
  displayName?: string;
}

/**
 * Reads and writes the signed-in caller's own Cognito attributes.
 *
 * An interface rather than a bare class so route tests can substitute one without an
 * AWS account, the same way `TokenVerifier` is substituted.
 */
export interface UserProfileClient {
  /** The caller's Cognito attributes. */
  getProfile(accessToken: string): Promise<CognitoUserProfile>;
  /** Writes the `name` standard attribute. Cognito stays the source of truth for it. */
  setDisplayName(accessToken: string, displayName: string): Promise<void>;
}

export class CognitoUserProfileClient implements UserProfileClient {
  private readonly client: CognitoIdentityProviderClient;

  constructor(options: { region?: string } = {}) {
    this.client = new CognitoIdentityProviderClient({
      region: options.region ?? optionalEnv('AWS_REGION', 'af-south-1'),
    });
  }

  async getProfile(accessToken: string): Promise<CognitoUserProfile> {
    const result = await this.run(() =>
      this.client.send(new GetUserCommand({ AccessToken: accessToken })),
    );

    const attributes = new Map(
      (result.UserAttributes ?? [])
        .filter((attribute) => attribute.Name !== undefined)
        .map((attribute) => [attribute.Name as string, attribute.Value ?? '']),
    );

    // `sub` rather than `Username`: the username is an alias — the email, on this pool
    // — and it changes if the email does, whereas `sub` is what every membership row,
    // audit row and `user` field already points at.
    const userId = attributes.get('sub');
    if (!userId) throw new UnauthorizedError('Cognito returned a user with no subject');

    const email = attributes.get('email');
    const displayName = attributes.get('name')?.trim();

    return {
      userId,
      ...(email ? { email } : {}),
      ...(displayName ? { displayName } : {}),
    };
  }

  async setDisplayName(accessToken: string, displayName: string): Promise<void> {
    await this.run(() =>
      this.client.send(
        new UpdateUserAttributesCommand({
          AccessToken: accessToken,
          UserAttributes: [{ Name: 'name', Value: displayName }],
        }),
      ),
    );
  }

  /**
   * Turns Cognito's own rejections of the token into a 401.
   *
   * The token was verified by `TokenVerifier` before the request reached a handler, so
   * a refusal here means it was revoked or expired in the interval — which is the
   * caller's problem to solve by refreshing, not a 500. Any other failure is left to
   * propagate as itself.
   */
  private async run<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name === 'NotAuthorizedException' || name === 'UserNotFoundException') {
        throw new UnauthorizedError('Invalid or expired token');
      }
      throw error;
    }
  }
}

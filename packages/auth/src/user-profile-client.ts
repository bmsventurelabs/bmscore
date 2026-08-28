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
  AssociateSoftwareTokenCommand,
  ChangePasswordCommand,
  CognitoIdentityProviderClient,
  GetUserCommand,
  GlobalSignOutCommand,
  SetUserMFAPreferenceCommand,
  UpdateUserAttributesCommand,
  VerifySoftwareTokenCommand,
  VerifyUserAttributeCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { BadRequestError, ConflictError, UnauthorizedError, optionalEnv } from '@bmscore/shared';

/** What Cognito holds about a person, as far as the platform cares. */
export interface CognitoUserProfile {
  userId: string;
  email?: string;
  displayName?: string;
  /**
   * Whether the address has been confirmed.
   *
   * Surfaced because changing an email leaves it **unverified until a code is entered**,
   * and a settings page that did not say so would show the new address as though the
   * change were finished — while Cognito still signs the person in with the old one.
   */
  emailVerified?: boolean;
  /** Whether a TOTP authenticator is enrolled and preferred. */
  mfaEnabled?: boolean;
}

/** A freshly associated TOTP secret, shown once so it can be scanned. */
export interface TotpEnrolment {
  /**
   * The base32 secret. Shown to the person exactly once, at enrolment, and never
   * stored by this platform — Cognito holds it, and the authenticator app holds it.
   */
  secret: string;
  /**
   * `otpauth://` URI for the QR code, assembled here rather than in the browser so the
   * issuer and account labels are one definition instead of one per client.
   */
  uri: string;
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

  /**
   * Changes the password of whoever holds this token.
   *
   * The current password is required by Cognito and is the point: an access token that
   * leaked from a browser must not be enough to lock its owner out of their account.
   *
   * **Existing sessions survive.** Cognito does not revoke tokens on a password change,
   * so somebody changing their password because they fear a session was stolen has to
   * also `signOutEverywhere` — which is exactly why the two sit next to each other on
   * the security page rather than one implying the other.
   */
  changePassword(accessToken: string, input: { current: string; next: string }): Promise<void>;

  /**
   * Starts an email change. Cognito emails a code to the **new** address.
   *
   * Nothing is final until `confirmEmailChange`. Until then the attribute is written
   * but unverified, and sign-in still uses the old address — which is why the caller
   * must be told, not just shown the new value.
   */
  startEmailChange(accessToken: string, email: string): Promise<void>;

  /** Confirms an email change with the code sent to the new address. */
  confirmEmailChange(accessToken: string, code: string): Promise<void>;

  /** Associates a TOTP secret. Not yet in force — `confirmMfa` is what enables it. */
  startMfaEnrolment(accessToken: string, accountLabel: string): Promise<TotpEnrolment>;

  /**
   * Verifies a code from the authenticator and makes TOTP the preferred factor.
   *
   * Two Cognito calls, in this order: verify, then prefer. Reversed, a person who
   * mistyped the secret into their app would have MFA switched on for an authenticator
   * that cannot produce a code they can sign in with.
   */
  confirmMfaEnrolment(accessToken: string, code: string): Promise<void>;

  /** Turns TOTP off. The associated secret stops being accepted. */
  disableMfa(accessToken: string): Promise<void>;

  /**
   * Revokes every refresh token this person holds, on every device.
   *
   * `enableTokenRevocation` is already set on the pool, so this is wiring rather than
   * infrastructure. Access tokens already issued stay valid until they expire — an
   * hour at most — because Cognito has no way to revoke one; the refresh tokens are
   * what stop the sessions coming back.
   */
  signOutEverywhere(accessToken: string): Promise<void>;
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
      emailVerified: attributes.get('email_verified') === 'true',
      // `PreferredMfaSetting` rather than the mere presence of a setting in the list:
      // an associated-but-not-preferred factor is not challenged at sign-in, so
      // reporting it as enabled would tell somebody they are protected when they
      // are not.
      mfaEnabled: result.PreferredMfaSetting === 'SOFTWARE_TOKEN_MFA',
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

  async changePassword(
    accessToken: string,
    input: { current: string; next: string },
  ): Promise<void> {
    try {
      await this.client.send(
        new ChangePasswordCommand({
          AccessToken: accessToken,
          PreviousPassword: input.current,
          ProposedPassword: input.next,
        }),
      );
    } catch (error) {
      const name = (error as { name?: string }).name;
      // Cognito reports a wrong *current password* with the same exception it uses for
      // an expired token, so `run`'s blanket 401 would sign the person out for a typo.
      // This is the one place the two have to be told apart, and the message is the
      // only signal there is.
      if (name === 'NotAuthorizedException') {
        throw new BadRequestError('That is not your current password');
      }
      if (name === 'InvalidPasswordException' || name === 'InvalidParameterException') {
        throw new BadRequestError((error as Error).message);
      }
      if (name === 'LimitExceededException' || name === 'TooManyRequestsException') {
        throw new ConflictError('Too many attempts. Wait a few minutes and try again.');
      }
      throw error;
    }
  }

  async startEmailChange(accessToken: string, email: string): Promise<void> {
    await this.run(() =>
      this.client.send(
        new UpdateUserAttributesCommand({
          AccessToken: accessToken,
          UserAttributes: [{ Name: 'email', Value: email }],
        }),
      ),
    );
  }

  async confirmEmailChange(accessToken: string, code: string): Promise<void> {
    try {
      await this.client.send(
        new VerifyUserAttributeCommand({
          AccessToken: accessToken,
          AttributeName: 'email',
          Code: code,
        }),
      );
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name === 'CodeMismatchException' || name === 'ExpiredCodeException') {
        throw new BadRequestError('That code is wrong or has expired');
      }
      throw error;
    }
  }

  async startMfaEnrolment(accessToken: string, accountLabel: string): Promise<TotpEnrolment> {
    const result = await this.run(() =>
      this.client.send(new AssociateSoftwareTokenCommand({ AccessToken: accessToken })),
    );

    const secret = result.SecretCode;
    if (!secret) throw new Error('Cognito returned no TOTP secret');

    return { secret, uri: totpUri(secret, accountLabel) };
  }

  async confirmMfaEnrolment(accessToken: string, code: string): Promise<void> {
    let status: string | undefined;
    try {
      const verified = await this.client.send(
        new VerifySoftwareTokenCommand({ AccessToken: accessToken, UserCode: code }),
      );
      status = verified.Status;
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name === 'CodeMismatchException' || name === 'EnableSoftwareTokenMFAException') {
        throw new BadRequestError('That code is wrong. Check your authenticator and try again.');
      }
      throw error;
    }

    if (status !== 'SUCCESS') {
      throw new BadRequestError('That code is wrong. Check your authenticator and try again.');
    }

    // Only now. See the note on the interface: preferring a factor before verifying it
    // locks somebody out with an authenticator that cannot answer the challenge.
    await this.run(() =>
      this.client.send(
        new SetUserMFAPreferenceCommand({
          AccessToken: accessToken,
          SoftwareTokenMfaSettings: { Enabled: true, PreferredMfa: true },
        }),
      ),
    );
  }

  async disableMfa(accessToken: string): Promise<void> {
    await this.run(() =>
      this.client.send(
        new SetUserMFAPreferenceCommand({
          AccessToken: accessToken,
          SoftwareTokenMfaSettings: { Enabled: false, PreferredMfa: false },
        }),
      ),
    );
  }

  async signOutEverywhere(accessToken: string): Promise<void> {
    await this.run(() => this.client.send(new GlobalSignOutCommand({ AccessToken: accessToken })));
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

/**
 * The `otpauth://` URI an authenticator app scans.
 *
 * Assembled once, here, rather than in whichever client happens to render the QR: the
 * issuer is what the app shows beside the code, and two definitions of it means two
 * different names for the same account in somebody's authenticator.
 */
function totpUri(secret: string, accountLabel: string): string {
  const issuer = 'bmscore';
  const label = encodeURIComponent(`${issuer}:${accountLabel}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}`;
}

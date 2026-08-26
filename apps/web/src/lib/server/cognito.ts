/**
 * Cognito operations, called server-side only (plan.md §8).
 *
 * Register, login, email verification and password reset are all native Cognito
 * flows; no password ever reaches a database of ours (plan.md line 368).
 *
 * `server-only` enforces the "server-side only" in that first line at build
 * time — a Client Component importing this fails to compile.
 */
import 'server-only';
import {
  AuthFlowType,
  CognitoIdentityProviderClient,
  ConfirmForgotPasswordCommand,
  ConfirmSignUpCommand,
  ForgotPasswordCommand,
  InitiateAuthCommand,
  ResendConfirmationCodeCommand,
  SignUpCommand,
  type AuthenticationResultType,
} from '@aws-sdk/client-cognito-identity-provider';

let client: CognitoIdentityProviderClient | undefined;

function cognito(): CognitoIdentityProviderClient {
  client ??= new CognitoIdentityProviderClient({
    region: process.env.AWS_REGION ?? 'af-south-1',
  });
  return client;
}

function clientId(): string {
  // Server-only, like AWS_REGION above — deliberately not NEXT_PUBLIC_, so no
  // Cognito configuration is shipped to the browser.
  const id = process.env.COGNITO_CLIENT_ID;
  if (!id) throw new Error('COGNITO_CLIENT_ID is not configured');
  return id;
}

export interface AuthTokens {
  accessToken: string;
  refreshToken?: string;
  expiresIn: number;
}

function toTokens(result: AuthenticationResultType | undefined): AuthTokens {
  if (!result?.AccessToken) throw new Error('Cognito returned no access token');
  return {
    accessToken: result.AccessToken,
    refreshToken: result.RefreshToken,
    expiresIn: result.ExpiresIn ?? 3600,
  };
}

export async function registerUser(email: string, password: string, fullName?: string) {
  const result = await cognito().send(
    new SignUpCommand({
      ClientId: clientId(),
      Username: email,
      Password: password,
      UserAttributes: [
        { Name: 'email', Value: email },
        ...(fullName ? [{ Name: 'name', Value: fullName }] : []),
      ],
    }),
  );
  return { userConfirmed: result.UserConfirmed === true };
}

export async function confirmRegistration(email: string, code: string): Promise<void> {
  await cognito().send(
    new ConfirmSignUpCommand({ ClientId: clientId(), Username: email, ConfirmationCode: code }),
  );
}

export async function resendConfirmationCode(email: string): Promise<void> {
  await cognito().send(
    new ResendConfirmationCodeCommand({ ClientId: clientId(), Username: email }),
  );
}

export async function login(email: string, password: string): Promise<AuthTokens> {
  const result = await cognito().send(
    new InitiateAuthCommand({
      ClientId: clientId(),
      AuthFlow: AuthFlowType.USER_PASSWORD_AUTH,
      AuthParameters: { USERNAME: email, PASSWORD: password },
    }),
  );
  return toTokens(result.AuthenticationResult);
}

export async function refresh(refreshToken: string): Promise<AuthTokens> {
  const result = await cognito().send(
    new InitiateAuthCommand({
      ClientId: clientId(),
      AuthFlow: AuthFlowType.REFRESH_TOKEN_AUTH,
      AuthParameters: { REFRESH_TOKEN: refreshToken },
    }),
  );
  return toTokens(result.AuthenticationResult);
}

export async function startPasswordReset(email: string): Promise<void> {
  await cognito().send(new ForgotPasswordCommand({ ClientId: clientId(), Username: email }));
}

export async function completePasswordReset(
  email: string,
  code: string,
  newPassword: string,
): Promise<void> {
  await cognito().send(
    new ConfirmForgotPasswordCommand({
      ClientId: clientId(),
      Username: email,
      ConfirmationCode: code,
      Password: newPassword,
    }),
  );
}

/**
 * Cognito error names mapped to messages safe to show a user.
 *
 * Deliberately vague about whether an account exists — the user pool is configured
 * with `preventUserExistenceErrors`, and this keeps our own messages consistent with
 * that rather than undoing it.
 */
export function describeCognitoError(error: unknown): string {
  const name = (error as { name?: string }).name;
  switch (name) {
    case 'UsernameExistsException':
      return 'That email address cannot be registered. Try signing in or resetting your password.';
    case 'InvalidPasswordException':
      return 'Password does not meet the requirements: at least 12 characters, with upper case, lower case and a digit.';
    case 'NotAuthorizedException':
      return 'Incorrect email or password.';
    case 'UserNotConfirmedException':
      return 'Please confirm your email address first — check your inbox for the code.';
    case 'CodeMismatchException':
      return 'That confirmation code is not correct.';
    case 'ExpiredCodeException':
      return 'That confirmation code has expired. Request a new one.';
    case 'LimitExceededException':
    case 'TooManyRequestsException':
      return 'Too many attempts. Please wait a moment and try again.';
    default:
      return 'Something went wrong. Please try again.';
  }
}

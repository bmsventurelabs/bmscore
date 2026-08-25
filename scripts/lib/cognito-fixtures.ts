/**
 * Cognito fixture users for the live verification scripts.
 *
 * Extracted from `live-fixtures.ts` when the acceptance runner needed the same three
 * operations — find this stage's pool, mint a confirmed user, sign it in — and copying
 * them would have meant two definitions of "which pool is ours" drifting apart every
 * time the dev stage is recycled and a new pool id appears.
 *
 * The users are admin-created and given a permanent password directly, skipping the
 * email confirmation the ordinary sign-up flow requires: Cognito's built-in sender is
 * rate-limited and there is no inbox to read a code from. Passwords are random and never
 * leave this machine; only the resulting tokens are written out, into the
 * already-ignored `.bmscore/`.
 */
import {
  AdminCreateUserCommand,
  AdminSetUserPasswordCommand,
  CognitoIdentityProviderClient,
  DescribeUserPoolClientCommand,
  InitiateAuthCommand,
  ListUserPoolClientsCommand,
  ListUserPoolsCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { randomBytes } from 'node:crypto';
import { createLogger, optionalEnv } from '@bmscore/shared';

const logger = createLogger({ service: 'cognito-fixtures' });

const STAGE = optionalEnv('BMSCORE_STAGE', 'dev');
const REGION = optionalEnv('AWS_REGION', 'af-south-1');

const cognito = new CognitoIdentityProviderClient({ region: REGION });

/** The pool this stage deployed. Discovered rather than configured — dev pools are ephemeral. */
export async function resolvePool(): Promise<{ userPoolId: string; clientId: string }> {
  const pools = await cognito.send(new ListUserPoolsCommand({ MaxResults: 60 }));
  const pool = pools.UserPools?.find((candidate) => candidate.Name === `bmscore-${STAGE}`);
  if (!pool?.Id) throw new Error(`No Cognito user pool named bmscore-${STAGE} in ${REGION}.`);

  const clients = await cognito.send(
    new ListUserPoolClientsCommand({ UserPoolId: pool.Id, MaxResults: 60 }),
  );
  const clientId = clients.UserPoolClients?.[0]?.ClientId;
  if (!clientId) throw new Error(`User pool ${pool.Id} has no app client.`);

  // The sign-in below uses USER_PASSWORD_AUTH — the same flow apps/web's backend-for-
  // frontend uses. Cognito's admin sign-in would need ALLOW_ADMIN_USER_PASSWORD_AUTH
  // added to the client, and widening a pool's auth flows to make a test convenient is
  // the wrong trade when the flow the product already uses works here.
  const described = await cognito.send(
    new DescribeUserPoolClientCommand({ UserPoolId: pool.Id, ClientId: clientId }),
  );
  const flows = described.UserPoolClient?.ExplicitAuthFlows ?? [];
  logger.info('resolved user pool', { user_pool_id: pool.Id, client_id: clientId, flows });

  return { userPoolId: pool.Id, clientId };
}

/** A password that satisfies any reasonable Cognito policy and is used exactly once. */
function generatePassword(): string {
  return `Aa1!${randomBytes(24).toString('base64url')}`;
}

export async function ensureUser(
  userPoolId: string,
  clientId: string,
  email: string,
): Promise<{ accessToken: string; idToken: string; userId: string }> {
  const password = generatePassword();

  try {
    await cognito.send(
      new AdminCreateUserCommand({
        UserPoolId: userPoolId,
        Username: email,
        MessageAction: 'SUPPRESS',
        UserAttributes: [
          { Name: 'email', Value: email },
          { Name: 'email_verified', Value: 'true' },
        ],
      }),
    );
    logger.info('created fixture user', { email });
  } catch (error) {
    if ((error as { name?: string }).name !== 'UsernameExistsException') throw error;
    logger.info('reusing existing fixture user', { email });
  }

  // Permanent, so the user is CONFIRMED and never lands in FORCE_CHANGE_PASSWORD.
  await cognito.send(
    new AdminSetUserPasswordCommand({
      UserPoolId: userPoolId,
      Username: email,
      Password: password,
      Permanent: true,
    }),
  );

  const auth = await cognito.send(
    new InitiateAuthCommand({
      ClientId: clientId,
      AuthFlow: 'USER_PASSWORD_AUTH',
      AuthParameters: { USERNAME: email, PASSWORD: password },
    }),
  );

  const accessToken = auth.AuthenticationResult?.AccessToken;
  const idToken = auth.AuthenticationResult?.IdToken;
  if (!accessToken || !idToken) {
    throw new Error(
      `Cognito returned no tokens for ${email}: ${JSON.stringify(auth.ChallengeName)}`,
    );
  }

  const claims = JSON.parse(
    Buffer.from(accessToken.split('.')[1]!, 'base64url').toString('utf8'),
  ) as { sub: string };

  return { accessToken, idToken, userId: claims.sub };
}

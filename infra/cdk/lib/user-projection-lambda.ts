/**
 * Inline Lambda source for the Cognito PostConfirmation trigger.
 *
 * Registration happens entirely in `apps/web` against Cognito and never touches the
 * API (`register/actions.ts` → `lib/server/cognito.ts`), so there is no request path
 * that could write the identity projection on the way past. A trigger is the only hook
 * that sees *every* account, including the ones Stage 3's invite-accept will create.
 *
 * Two things about it are load-bearing:
 *
 *   **It must never fail the confirmation.** Cognito treats a throwing PostConfirmation
 *   as a failed confirm, which would leave a person who typed a correct code unable to
 *   finish signing up. A missing projection row costs a rendered id and self-heals on
 *   the caller's next `GET /api/me`; a failed confirmation costs the account. So every
 *   error is logged and swallowed, and the event is returned unchanged.
 *
 *   **It writes, and does not overwrite.** `PostConfirmation` also fires for
 *   `ConfirmForgotPassword`, on an account whose row already exists and may since have
 *   accumulated preferences. Hence an UpdateItem that sets identity and leaves
 *   everything else alone, rather than the PutItem that reads more naturally.
 *
 * Kept as inline source (no bundler) for the same reason `engine-version-lambda.ts` is:
 * the infrastructure has no build step of its own, and the AWS SDK v3 is already present
 * in the managed Node.js runtime.
 */
export const USER_PROJECTION_LAMBDA_SOURCE = /* js */ `
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, UpdateCommand } = require('@aws-sdk/lib-dynamodb');
const { SQSClient, SendMessageCommand } = require('@aws-sdk/client-sqs');
const { randomBytes } = require('node:crypto');

const TABLE = process.env.USERS_TABLE_NAME;
const QUEUE_URL = process.env.NOTIFICATIONS_QUEUE_URL;
const APP_URL = process.env.APP_URL || 'https://localhost';

const client = DynamoDBDocumentClient.from(
  new DynamoDBClient({ region: process.env.AWS_REGION }),
  { marshallOptions: { removeUndefinedValues: true } },
);
const sqs = new SQSClient({ region: process.env.AWS_REGION });

/**
 * A ULID-shaped id, matching \`newId()\` in @bmscore/shared — same Crockford base32
 * alphabet, same 10 characters of timestamp and 16 of randomness.
 *
 * Reimplemented rather than imported because this file is inline source with no bundler,
 * which is the tradeoff the header describes. The *shape* has to match: the id is the
 * send log's partition key and is validated against \`^[0-9a-z]{26}$\` by
 * \`EmailMessageSchema\` before the sender will touch the message, so a UUID here would
 * be rejected at the far end with nothing pointing back at this function.
 */
function newId() {
  const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
  let time = '';
  let remaining = Date.now();
  for (let i = 0; i < 10; i++) {
    time = ALPHABET[remaining % 32] + time;
    remaining = Math.floor(remaining / 32);
  }

  const bytes = randomBytes(16);
  let random = '';
  for (let i = 0; i < 16; i++) random += ALPHABET[bytes[i] % 32];

  return time + random;
}

/**
 * Puts a welcome email on the notifications queue.
 *
 * Publishing rather than sending: this function has no provider key and no reason to
 * hold one. Failure is swallowed for the same reason the projection write is — a
 * missing welcome email is a nicety, and a failed confirmation costs an account.
 */
async function enqueueWelcome(userId, email, displayName) {
  if (!QUEUE_URL) return;

  await sqs.send(
    new SendMessageCommand({
      QueueUrl: QUEUE_URL,
      MessageBody: JSON.stringify({
        message_id: newId(),
        template_key: 'user.welcome',
        to: email,
        variables: { display_name: displayName || email, app_url: APP_URL },
        queued_at: new Date().toISOString(),
      }),
    }),
  );

  console.log('post-confirmation: queued welcome email', { user_id: userId });
}

exports.handler = async (event) => {
  try {
    const attributes = (event.request && event.request.userAttributes) || {};
    const userId = attributes.sub;
    const email = attributes.email;

    // Without both of these there is nothing to project. Neither should ever be absent
    // — email is a required attribute and sub is assigned by Cognito — so this is a
    // guard against a trigger source we have not thought about, not an expected path.
    if (!userId || !email) {
      console.warn('post-confirmation: no sub or email to project', {
        trigger_source: event.triggerSource,
        has_sub: Boolean(userId),
        has_email: Boolean(email),
      });
      return event;
    }

    // The 'name' standard attribute, which the register form has always collected.
    const displayName = typeof attributes.name === 'string' ? attributes.name.trim() : '';
    const now = new Date().toISOString();

    const sets = [
      '#email = :email',
      'updated_at = :now',
      'created_at = if_not_exists(created_at, :now)',
      'preferences = if_not_exists(preferences, :empty)',
    ];
    const values = { ':email': email.toLowerCase(), ':now': now, ':empty': {} };

    // A later sign-up cannot blank a name someone has since set through PATCH /api/me,
    // because this only writes one when Cognito actually carries one.
    if (displayName) {
      sets.push('display_name = :display_name');
      values[':display_name'] = displayName;
    }

    await client.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { user_id: userId },
        UpdateExpression: 'SET ' + sets.join(', '),
        ExpressionAttributeNames: { '#email': 'email' },
        ExpressionAttributeValues: values,
      }),
    );

    console.log('post-confirmation: projected user', {
      user_id: userId,
      trigger_source: event.triggerSource,
      named: Boolean(displayName),
    });

    // Only for a genuine sign-up. PostConfirmation also fires for
    // ConfirmForgotPassword, and welcoming somebody to a product they have been using
    // for six months — in the same breath as their password reset — reads as a bug,
    // because it is one.
    if (event.triggerSource === 'PostConfirmation_ConfirmSignUp') {
      await enqueueWelcome(userId, email, displayName);
    }
  } catch (error) {
    // Deliberately not rethrown — see the header. The row is recoverable; the account
    // would not be.
    console.error('post-confirmation: could not project user', {
      trigger_source: event && event.triggerSource,
      error: error && error.message,
    });
  }

  return event;
};
`;

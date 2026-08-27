/**
 * Cognito's `CustomEmailSender` trigger — verification and password-reset mail.
 *
 * ## Why this trigger and not `customMessage`
 *
 * `customMessage` only rewrites the body; **Cognito still does the sending**, so it
 * keeps Cognito's built-in sender and the low daily cap that comes with it. `decisions.md`
 * §5 flags that sender as development-only, and the point of this stage is to stop using
 * it. The two triggers are not substitutes, and `customMessage` is the one that looks
 * cheaper right up until it changes nothing.
 *
 * ## The KMS requirement, which is the trap
 *
 * A user pool with `CustomEmailSender` encrypts every one-time code with a KMS key and
 * hands the Lambda the ciphertext. **Decrypting it is this function's job** — there is no
 * way to ask Cognito for plaintext. Hence the KMS client, the `kms:Decrypt` grant in
 * `AuthStack`, and the base64 hop: `request.code` is base64-encoded ciphertext, not the
 * code.
 *
 * ## Why this sends directly instead of enqueuing
 *
 * Everything else publishes to the notifications queue. This does not, because it holds
 * a decrypted one-time code: enqueuing would widen that code's exposure from this
 * function's memory to a queue with four days of retention, in exchange for nothing. The
 * trigger already runs outside the VPC and can reach the provider itself.
 *
 * ## Why it throws
 *
 * Unlike the PostConfirmation trigger — which swallows everything, because a missing
 * profile row is cosmetic and a failed confirmation costs an account — a failure here
 * means **the user will never receive the code they are waiting for**. Failing the
 * sign-up returns an error they can act on and leaves no account behind; succeeding
 * silently strands them with an unconfirmed account and no way to know why.
 */
import { DecryptCommand, KMSClient } from '@aws-sdk/client-kms';
import type { EmailTemplateKey } from '@bmscore/notifications';
import { optionalEnv } from '@bmscore/shared';
import { getContext } from './context.js';

/** Cognito's own shape. Not in `@types/aws-lambda` at the version pinned here. */
interface CustomEmailSenderEvent {
  triggerSource: string;
  userPoolId: string;
  userName: string;
  request: {
    type: string;
    /** Base64-encoded KMS ciphertext. Never the code itself. */
    code?: string;
    userAttributes?: Record<string, string>;
    clientMetadata?: Record<string, string>;
  };
}

let kms: KMSClient | undefined;

function kmsClient(): KMSClient {
  kms ??= new KMSClient({ region: optionalEnv('AWS_REGION', 'af-south-1') });
  return kms;
}

/**
 * Which template each trigger source maps to.
 *
 * The sources that carry no code — `CustomEmailSender_AccountTakeOverNotification`, and
 * the admin-create flow this deployment does not use — are absent on purpose, so a new
 * Cognito flow shows up as an explicit "unhandled" log line rather than sending somebody
 * a password-reset email because that was the nearest match.
 */
const TEMPLATE_FOR_TRIGGER: Record<string, EmailTemplateKey> = {
  CustomEmailSender_SignUp: 'user.verify_email',
  CustomEmailSender_ResendCode: 'user.verify_email',
  CustomEmailSender_ForgotPassword: 'user.reset_password',
  // Stage 5 adds "change your email address", which verifies the new one the same way.
  CustomEmailSender_UpdateUserAttribute: 'user.verify_email',
  CustomEmailSender_VerifyUserAttribute: 'user.verify_email',
};

export async function handler(event: CustomEmailSenderEvent): Promise<CustomEmailSenderEvent> {
  const context = await getContext();
  const templateKey = TEMPLATE_FOR_TRIGGER[event.triggerSource];

  if (!templateKey) {
    // Returning rather than throwing: an unhandled source is a flow nobody enabled, and
    // failing it would break that flow entirely rather than merely not mailing about it.
    context.logger.warn('unhandled cognito email trigger', {
      trigger_source: event.triggerSource,
    });
    return event;
  }

  const to = event.request.userAttributes?.email;
  if (!to) throw new Error(`No email address on ${event.triggerSource}`);

  if (!event.request.code) throw new Error(`No code on ${event.triggerSource}`);

  const decrypted = await kmsClient().send(
    new DecryptCommand({
      CiphertextBlob: Buffer.from(event.request.code, 'base64'),
      KeyId: process.env.COGNITO_CODE_KMS_KEY_ARN,
    }),
  );

  const code = decrypted.Plaintext
    ? Buffer.from(decrypted.Plaintext).toString('utf8')
    : undefined;
  if (!code) throw new Error('KMS returned no plaintext for the Cognito code');

  // `sendNow` writes the send log like every other path, so a verification email that
  // never arrived is as diagnosable as an invitation that never arrived.
  await context.sender.sendNow({ templateKey, to, variables: { code } });

  context.logger.info('sent cognito email', {
    trigger_source: event.triggerSource,
    template_key: templateKey,
    // Never the code, and never the address.
    user_pool_id: event.userPoolId,
  });

  return event;
}

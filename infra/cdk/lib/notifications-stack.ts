/**
 * Notifications — outbound email, and the only part of this platform with egress.
 *
 * ## Why this is its own stack
 *
 * It could have gone in `AuthStack`, which owns the Cognito trigger, or in
 * `SharedComputeStack`, which already holds the messaging and control-plane references.
 * Both would have been worse names for what this is. Auth would then be sending
 * invitations; SharedCompute is "the three Fargate services and the load balancer in
 * front of them", and none of these is either.
 *
 * More to the point, this stack is where the platform's **egress boundary** lives, and a
 * boundary is easier to keep honest when it has a name. Everything here runs with **no
 * VPC attachment**. Everything else runs `PRIVATE_ISOLATED` behind `natGateways: 0`.
 * `decisions.md` invariant 9 — "tenant databases have no route from outside the VPC" —
 * survives precisely because these functions have no route *into* the VPC either; they
 * reach DynamoDB, KMS, Secrets Manager and the provider, and nothing else.
 *
 * ## One image, three functions
 *
 * `apps/email-sender` builds once and is deployed three times with different handlers.
 * They share a template resolver, a renderer and a send log, so a wording change or a
 * logging fix cannot reach one entry point and miss another — which is exactly what
 * three separately packaged functions would eventually do.
 *
 *   - **Sender** — consumes the notifications queue. The path every VPC task uses.
 *   - **Cognito** — the `CustomEmailSender` trigger. Sends directly rather than
 *     enqueuing, because it holds a decrypted one-time code.
 *   - **Webhook** — a Function URL receiving bounces and complaints.
 */
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as ecrAssets from 'aws-cdk-lib/aws-ecr-assets';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaEventSources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';
import type { BmsCoreConfig } from './config.js';
import type { ControlPlaneStack } from './control-plane-stack.js';
import type { MessagingStack } from './messaging-stack.js';

export interface NotificationsStackProps extends StackProps {
  config: BmsCoreConfig;
  controlPlane: ControlPlaneStack;
  messaging: MessagingStack;
  /**
   * Monorepo root, and what to leave out of the build context.
   *
   * The asset is constructed **inside this stack** rather than handed in, because a
   * `DockerImageAsset` must be scoped to a Stack — created against the App it fails
   * synth with `ShouldBeCreatedInStackScope`. So the caller supplies the inputs and the
   * stack owns the construct.
   */
  imageContext: { directory: string; exclude: string[] };
}

export class NotificationsStack extends Stack {
  /**
   * Handed to `AuthStack` as the user pool's `customSenderKmsKey`.
   *
   * Cognito encrypts every one-time code with this key before handing it to the trigger,
   * and the trigger decrypts it. There is no way to ask Cognito for plaintext, which is
   * why `CustomEmailSender` requires a key at all and why the cheaper-looking
   * `customMessage` trigger is not a substitute — that one only rewrites the body and
   * leaves Cognito doing the sending, rate limit included.
   */
  readonly codeKmsKey: kms.Key;
  /** The `CustomEmailSender` target. `AuthStack` wires it to the user pool. */
  readonly cognitoEmailFn: lambda.Function;
  readonly senderFn: lambda.Function;
  readonly webhookFn: lambda.Function;
  readonly providerSecret: secretsmanager.Secret;
  readonly image: ecrAssets.DockerImageAsset;

  constructor(scope: Construct, id: string, props: NotificationsStackProps) {
    super(scope, id, props);
    const { config } = props;
    const { stage, removalPolicy } = config;

    // ---------------------------------------------------------------------
    // Provider credentials
    // ---------------------------------------------------------------------
    //
    // Created holding placeholders and filled in by an operator afterwards. That order
    // is deliberate: a Resend key cannot be minted by CloudFormation, so the alternative
    // is a stack that will not deploy until somebody has an account. The sender treats
    // a placeholder as "not configured yet" and logs what it would have sent, so a stage
    // is usable before anybody has signed up to a mail provider.
    //
    // Both keys in one secret because they are read together and rotated together — and
    // because a webhook signing key must not be a Lambda environment variable, which is
    // readable by anyone holding `lambda:GetFunctionConfiguration`.
    this.providerSecret = new secretsmanager.Secret(this, 'EmailProviderSecret', {
      secretName: `bmscore/${stage}/email/provider`,
      description: 'Resend API key and delivery-webhook signing secret',
      secretObjectValue: {},
      removalPolicy,
    });

    // Cognito needs `kms:Encrypt`, the trigger needs `kms:Decrypt`, and nothing else
    // touches this key. Rotation is on because the codes it protects are short-lived, so
    // a rotation can never strand anything that still needs decrypting.
    this.codeKmsKey = new kms.Key(this, 'CognitoCodeKey', {
      alias: `alias/bmscore-${stage}-cognito-codes`,
      description: 'Encrypts Cognito one-time codes in transit to the custom email sender',
      enableKeyRotation: true,
      removalPolicy,
      // A key scheduled for deletion cannot be recovered after the window closes, and on
      // a stage built to be destroyed there is nothing worth a longer wait.
      pendingWindow: removalPolicy === RemovalPolicy.DESTROY ? Duration.days(7) : undefined,
    });

    // ---------------------------------------------------------------------
    // The image, three times
    // ---------------------------------------------------------------------
    this.image = new ecrAssets.DockerImageAsset(this, 'EmailSenderImage', {
      directory: props.imageContext.directory,
      file: 'apps/email-sender/Dockerfile',
      // Pinned rather than inherited from the build host, so the image architecture
      // always matches the ARM64 the functions below declare.
      platform: ecrAssets.Platform.LINUX_ARM64,
      exclude: props.imageContext.exclude,
    });

    const sharedEnvironment: Record<string, string> = {
      BMSCORE_STAGE: stage,
      CONTROL_PLANE_TABLE_EMAIL_TEMPLATES: props.controlPlane.emailTemplates.tableName,
      CONTROL_PLANE_TABLE_EMAIL_LOG: props.controlPlane.emailLog.tableName,
      EMAIL_PROVIDER_SECRET_ARN: this.providerSecret.secretArn,
      // Overridable per stage once a domain exists. The `.invalid` TLD is reserved by
      // RFC 2606 and can never resolve, so an unconfigured stage fails at the provider
      // with "unverified domain" rather than mailing a real address by accident.
      EMAIL_FROM_ADDRESS: process.env.EMAIL_FROM_ADDRESS ?? 'bmscore <no-reply@bmscore.invalid>',
      ...(process.env.APP_URL ? { APP_URL: process.env.APP_URL } : {}),
    };

    const makeFunction = (
      id_: string,
      options: { handler: string; timeout: Duration; description: string },
    ): lambda.Function =>
      new lambda.Function(this, id_, {
        functionName: `bmscore-${stage}-${id_.toLowerCase()}`,
        description: options.description,
        // No `vpc` property anywhere in this file. That absence is the invariant — see
        // the header — so adding one here is a decision about the platform's egress,
        // not a configuration tweak.
        runtime: lambda.Runtime.FROM_IMAGE,
        handler: lambda.Handler.FROM_IMAGE,
        code: lambda.Code.fromEcrImage(this.image.repository, {
          tagOrDigest: this.image.imageTag,
          cmd: [options.handler],
        }),
        // ARM is cheaper per millisecond and the image is built for it.
        architecture: lambda.Architecture.ARM_64,
        memorySize: 512,
        timeout: options.timeout,
        environment: sharedEnvironment,
        logGroup: new logs.LogGroup(this, `${id_}Logs`, {
          retention: logs.RetentionDays.ONE_MONTH,
          removalPolicy,
        }),
      });

    this.senderFn = makeFunction('EmailSender', {
      handler: 'apps/email-sender/dist/sqs.handler',
      description: 'Renders and sends queued email',
      // Comfortably inside the queue's 60-second visibility timeout, so a slow send
      // fails and is redelivered rather than running past the point where SQS has
      // already handed the message to a second invocation.
      timeout: Duration.seconds(30),
    });

    this.cognitoEmailFn = makeFunction('CognitoEmail', {
      handler: 'apps/email-sender/dist/cognito.handler',
      description: 'Cognito CustomEmailSender: verification and password-reset mail',
      // A person is watching a sign-up form while this runs, and Cognito fails the
      // operation if it times out — so this is the one handler where latency is a
      // user-visible property rather than a cost.
      timeout: Duration.seconds(15),
    });

    this.webhookFn = makeFunction('EmailWebhook', {
      handler: 'apps/email-sender/dist/webhook.handler',
      description: 'Receives delivery bounces and complaints',
      timeout: Duration.seconds(15),
    });

    // ---------------------------------------------------------------------
    // Permissions — each function gets only what its handler does
    // ---------------------------------------------------------------------
    for (const fn of [this.senderFn, this.cognitoEmailFn, this.webhookFn]) {
      this.providerSecret.grantRead(fn);
      // Read-only on templates. A sender that could rewrite the wording of the mail it
      // is about to send is a strictly larger blast radius for no capability gained.
      props.controlPlane.emailTemplates.grantReadData(fn);
    }

    // The two that send write the log; the webhook amends it.
    props.controlPlane.emailLog.grantReadWriteData(this.senderFn);
    props.controlPlane.emailLog.grantReadWriteData(this.cognitoEmailFn);
    props.controlPlane.emailLog.grantReadWriteData(this.webhookFn);

    // Decrypt only. The trigger never encrypts anything — Cognito does that — so
    // granting `kms:Encrypt` here would hand it the ability to mint ciphertexts the
    // pool would accept.
    this.codeKmsKey.grantDecrypt(this.cognitoEmailFn);

    // ---------------------------------------------------------------------
    // Event sources
    // ---------------------------------------------------------------------
    this.senderFn.addEventSource(
      new lambdaEventSources.SqsEventSource(props.messaging.notificationsQueue, {
        batchSize: 10,
        // Without this, one undeliverable message in a batch of ten redelivers all ten:
        // nine people receive the same email five times before the bad one reaches the
        // DLQ. The handler returns the failed ids instead of throwing.
        reportBatchItemFailures: true,
      }),
    );

    // A Function URL, not an API Gateway. There is one route, it needs no authoriser —
    // the request is authenticated by its Svix signature, which is what a webhook is —
    // and no usage plan, so a REST API would be a second service to configure and pay
    // for in front of a single POST.
    const webhookUrl = this.webhookFn.addFunctionUrl({
      // Public by necessity: a third party posts here and cannot sign SigV4. The
      // signature check in the handler is what makes that safe, and it refuses outright
      // when no signing secret is configured rather than trusting an unverified body.
      authType: lambda.FunctionUrlAuthType.NONE,
    });

    new CfnOutput(this, 'EmailWebhookUrl', {
      value: webhookUrl.url,
      description: 'Register this as the Resend webhook endpoint',
    });
    new CfnOutput(this, 'EmailProviderSecretArn', {
      value: this.providerSecret.secretArn,
      description: 'Put the Resend API key and webhook secret here',
    });
    new CfnOutput(this, 'CognitoCodeKeyArn', { value: this.codeKmsKey.keyArn });
  }
}

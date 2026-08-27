/**
 * Authentication — Cognito User Pool (plan.md §8).
 *
 * Register, login, email verification and password reset are all native Cognito
 * flows; plan.md line 368 forbids building a password database, and the app client
 * below is configured so the SvelteKit frontend can drive those flows directly with
 * its own UI (no Hosted UI redirect).
 *
 * No SSO or SCIM — explicitly out of scope for MVP (line 370, §55).
 */
import { CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';
import type { BmsCoreConfig } from './config.js';
import type { ControlPlaneStack } from './control-plane-stack.js';
import type { MessagingStack } from './messaging-stack.js';
import type { NotificationsStack } from './notifications-stack.js';
import { USER_PROJECTION_LAMBDA_SOURCE } from './user-projection-lambda.js';

export interface AuthStackProps extends StackProps {
  config: BmsCoreConfig;
  /**
   * Needed for the `users` table alone. This is the only dependency Auth has on the
   * control plane, and it points the way the graph already flows — SharedCompute
   * depends on both — so it introduces no cycle.
   */
  controlPlane: ControlPlaneStack;
  /** The notifications queue the projection trigger puts a welcome email on. */
  messaging: MessagingStack;
  /**
   * Supplies the `CustomEmailSender` target and the KMS key Cognito encrypts its
   * one-time codes with. Auth owns the user pool; Notifications owns everything with
   * egress, and this is where the two meet.
   */
  notifications: NotificationsStack;
}

export class AuthStack extends Stack {
  readonly userPool: cognito.UserPool;
  readonly userPoolClient: cognito.UserPoolClient;

  constructor(scope: Construct, id: string, props: AuthStackProps) {
    super(scope, id, props);
    const { stage, removalPolicy } = props.config;

    // ---------------------------------------------------------------------
    // Identity projection trigger
    // ---------------------------------------------------------------------
    //
    // No VPC attachment, deliberately: this function talks to DynamoDB and to nothing
    // in the tenant network, and putting it in the isolated subnets would mean either a
    // NAT gateway or a fourth interface endpoint for no gain. §1.9 is untouched because
    // the function has no route *into* the VPC either.
    const userProjectionFn = new lambda.Function(this, 'UserProjectionFn', {
      functionName: `bmscore-${stage}-user-projection`,
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(USER_PROJECTION_LAMBDA_SOURCE),
      timeout: Duration.seconds(10),
      environment: {
        USERS_TABLE_NAME: props.controlPlane.users.tableName,
        // The trigger enqueues a welcome email as well as writing the projection. It
        // publishes rather than sending because it has no reason to hold the provider
        // key — unlike the Cognito email trigger, which is handed a code it must decrypt
        // and send itself.
        NOTIFICATIONS_QUEUE_URL: props.messaging.notificationsQueue.queueUrl,
        APP_URL: process.env.APP_URL ?? '',
      },
      logGroup: new logs.LogGroup(this, 'UserProjectionFnLogs', {
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy,
      }),
    });

    // Write only. The trigger has no reason to read a profile, and withholding the read
    // means a bug here cannot turn into an enumeration of every user on the platform.
    props.controlPlane.users.grantWriteData(userProjectionFn);
    props.messaging.notificationsQueue.grantSendMessages(userProjectionFn);

    this.userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: `bmscore-${stage}`,
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      signInCaseSensitive: false,
      autoVerify: { email: true },
      standardAttributes: {
        email: { required: true, mutable: true },
        fullname: { required: false, mutable: true },
      },
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: false,
        tempPasswordValidity: Duration.days(3),
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      // Cognito's built-in sender is capped at a low daily volume and is intended for
      // development. Wire SES before real user traffic — noted in the README.
      // **No `email:` property.** `UserPoolEmail.withCognito()` used to be here, and
      // `decisions.md` §5 flags it as rate-limited and development-only. The
      // `customSenderKmsKey` + `customEmailSender` pair below replaces it outright:
      // Cognito hands every message to our own Lambda, which renders it from the
      // `email-templates` table and sends it through Resend. Setting both an `email`
      // provider and a custom sender is not a fallback — the custom sender wins, and
      // the other would only be misleading.
      customSenderKmsKey: props.notifications.codeKmsKey,
      lambdaTriggers: {
        // Fires once per confirmed account, whatever path created it — including the
        // invite-accept registration Stage 3 adds, which is why the hook is here rather
        // than in the one registration action `apps/web` happens to have today.
        postConfirmation: userProjectionFn,
        customEmailSender: props.notifications.cognitoEmailFn,
      },
      removalPolicy,
      deletionProtection: !props.config.isEphemeral,
    });

    this.userPoolClient = this.userPool.addClient('WebClient', {
      userPoolClientName: `bmscore-${stage}-web`,
      // The SvelteKit server is a backend-for-frontend: the browser never talks to
      // Cognito directly, and tokens live in httpOnly cookies rather than
      // localStorage. USER_PASSWORD_AUTH is therefore the right flow — the password
      // travels browser → our server → Cognito over TLS and is never exposed to
      // client-side JavaScript, which is what SRP would otherwise buy us.
      generateSecret: false,
      authFlows: {
        userSrp: false,
        userPassword: true,
        adminUserPassword: false,
        custom: false,
      },
      preventUserExistenceErrors: true,
      accessTokenValidity: Duration.hours(1),
      idTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.days(30),
      enableTokenRevocation: true,
    });

    new CfnOutput(this, 'UserPoolId', { value: this.userPool.userPoolId });
    new CfnOutput(this, 'UserPoolClientId', { value: this.userPoolClient.userPoolClientId });
  }

  get authEnvironment(): Record<string, string> {
    return {
      COGNITO_USER_POOL_ID: this.userPool.userPoolId,
      COGNITO_CLIENT_ID: this.userPoolClient.userPoolClientId,
      COGNITO_TOKEN_USE: 'access',
    };
  }
}

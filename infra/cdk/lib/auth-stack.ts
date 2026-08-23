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
import type { Construct } from 'constructs';
import type { BmsCoreConfig } from './config.js';

export interface AuthStackProps extends StackProps {
  config: BmsCoreConfig;
}

export class AuthStack extends Stack {
  readonly userPool: cognito.UserPool;
  readonly userPoolClient: cognito.UserPoolClient;

  constructor(scope: Construct, id: string, props: AuthStackProps) {
    super(scope, id, props);
    const { stage, removalPolicy } = props.config;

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
      email: cognito.UserPoolEmail.withCognito(),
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

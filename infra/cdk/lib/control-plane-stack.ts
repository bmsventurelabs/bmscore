/**
 * Control plane — DynamoDB tables for shared routing and identity metadata
 * (plan.md §6).
 *
 * Separate tables per entity rather than a single-table design: plan.md line 237
 * explicitly asks for clarity over clever single-table modelling, and at control-plane
 * volumes (one row per organisation, a handful per user) the access-pattern savings
 * single-table buys are not worth the readability cost.
 *
 * On-demand billing throughout — control-plane traffic is low and bursty, and
 * provisioned capacity would mean capacity planning for no benefit.
 */
import { CfnOutput, Stack, type StackProps } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import type { Construct } from 'constructs';
import { controlPlaneTableName } from '@bmscore/shared';
import type { BmsCoreConfig } from './config.js';

export interface ControlPlaneStackProps extends StackProps {
  config: BmsCoreConfig;
}

export class ControlPlaneStack extends Stack {
  readonly organisations: dynamodb.Table;
  readonly memberships: dynamodb.Table;
  readonly users: dynamodb.Table;
  readonly invitations: dynamodb.Table;
  readonly apiKeys: dynamodb.Table;
  readonly tenantRegistry: dynamodb.Table;
  readonly provisioningJobs: dynamodb.Table;
  readonly tenantUsageDaily: dynamodb.Table;
  readonly templateInstallations: dynamodb.Table;
  readonly sharedClusters: dynamodb.Table;
  readonly emailTemplates: dynamodb.Table;
  readonly emailLog: dynamodb.Table;
  /**
   * Which organisation owns one of *our* addresses on a messaging provider (§2.29).
   *
   * Control plane rather than tenant database, because `apps/ingress` must answer "whose
   * is this?" before it knows which tenant database to open — that is what the lookup is
   * *for*. Read-only to ingress, and it is the only table ingress may read at all.
   */
  readonly channelEndpoints: dynamodb.Table;

  constructor(scope: Construct, id: string, props: ControlPlaneStackProps) {
    super(scope, id, props);
    const { stage, removalPolicy, isEphemeral } = props.config;

    const common = {
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy,
      // PITR is pointless on a stage designed to be destroyed, and costs money.
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: !isEphemeral },
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
    } satisfies Partial<dynamodb.TableProps>;

    this.organisations = new dynamodb.Table(this, 'Organisations', {
      tableName: controlPlaneTableName(stage, 'organisations'),
      partitionKey: { name: 'organisation_id', type: dynamodb.AttributeType.STRING },
      ...common,
    });

    this.memberships = new dynamodb.Table(this, 'Memberships', {
      tableName: controlPlaneTableName(stage, 'memberships'),
      // A user belongs to many organisations (plan.md line 346), so the composite key
      // is (user, organisation) and the authorization lookup is a single GetItem.
      partitionKey: { name: 'user_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'organisation_id', type: dynamodb.AttributeType.STRING },
      ...common,
    });

    this.memberships.addGlobalSecondaryIndex({
      indexName: 'by-organisation',
      partitionKey: { name: 'organisation_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'user_id', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // The identity projection: who a Cognito `sub` is, so a member list, an audit row
    // or a `user` field cell can render a person instead of an opaque id. Written by
    // the PostConfirmation trigger in AuthStack and by `PATCH /api/me`; it holds no
    // role and no organisation, because membership is what turns an id into access and
    // that lives in the table above.
    this.users = new dynamodb.Table(this, 'Users', {
      tableName: controlPlaneTableName(stage, 'users'),
      partitionKey: { name: 'user_id', type: dynamodb.AttributeType.STRING },
      ...common,
    });

    // "Which account owns this email?" — the question invite-accept asks before it has
    // any `sub` to look up, and the one the backfill script asks per Cognito user.
    // Emails are stored lowered, because Cognito's sign-in alias is case-insensitive
    // and a GSI partition key is not.
    this.users.addGlobalSecondaryIndex({
      indexName: 'by-email',
      partitionKey: { name: 'email', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // Who has been asked to join, and what became of the asking. Keyed by organisation
    // because that is who owns the list and who lists it; the two indexes below are the
    // two questions the base key cannot answer.
    this.invitations = new dynamodb.Table(this, 'Invitations', {
      tableName: controlPlaneTableName(stage, 'invitations'),
      partitionKey: { name: 'organisation_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'invitation_id', type: dynamodb.AttributeType.STRING },
      ...common,
    });

    // The accept path starts from a link and knows no organisation. It is the only
    // control-plane lookup keyed by something a stranger is holding — which is exactly
    // why the key is a SHA-256 of the token and not the token: this index is queryable
    // by anyone who can reach DynamoDB, and a table dump must not be a set of usable
    // invitations. See `invitation-token.ts`.
    this.invitations.addGlobalSecondaryIndex({
      indexName: 'by-token-hash',
      partitionKey: { name: 'token_hash', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // "Is this address already waiting on an invitation here?" — asked before a second
    // one is created. Stored lowered, like `users.email`, because a GSI partition key
    // is case-sensitive and a mail address is not.
    this.invitations.addGlobalSecondaryIndex({
      indexName: 'by-email',
      partitionKey: { name: 'email', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'organisation_id', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // Programmatic credentials. Partitioned by the key's own id, not by organisation,
    // because the access pattern that must be fast is *authentication*: a presented key
    // carries its id, so verifying it is one GetItem. Partitioning by organisation would
    // make every authenticated API request a Query.
    this.apiKeys = new dynamodb.Table(this, 'ApiKeys', {
      tableName: controlPlaneTableName(stage, 'api-keys'),
      partitionKey: { name: 'api_key_id', type: dynamodb.AttributeType.STRING },
      ...common,
    });

    // The settings page — the rare read, hence an index rather than the base key.
    this.apiKeys.addGlobalSecondaryIndex({
      indexName: 'by-organisation',
      partitionKey: { name: 'organisation_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'created_at', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    this.tenantRegistry = new dynamodb.Table(this, 'TenantRegistry', {
      tableName: controlPlaneTableName(stage, 'tenant-registry'),
      // One organisation, one tenant data plane (plan.md §2) — the key enforces it.
      partitionKey: { name: 'organisation_id', type: dynamodb.AttributeType.STRING },
      ...common,
    });

    this.provisioningJobs = new dynamodb.Table(this, 'ProvisioningJobs', {
      tableName: controlPlaneTableName(stage, 'provisioning-jobs'),
      partitionKey: { name: 'provisioning_job_id', type: dynamodb.AttributeType.STRING },
      ...common,
    });

    this.provisioningJobs.addGlobalSecondaryIndex({
      indexName: 'by-organisation',
      partitionKey: { name: 'organisation_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'created_at', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // Table exists from Phase 1; metering writes land in Phase 5.
    this.tenantUsageDaily = new dynamodb.Table(this, 'TenantUsageDaily', {
      tableName: controlPlaneTableName(stage, 'tenant-usage-daily'),
      partitionKey: { name: 'organisation_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'usage_date', type: dynamodb.AttributeType.STRING },
      ...common,
    });

    // Which starter templates each organisation has installed (Phase 5). Control-plane
    // rather than tenant data: the install screen renders state for an organisation
    // whose database may be paused, and a failure before the tenant was ever reachable
    // still has to be reportable.
    this.templateInstallations = new dynamodb.Table(this, 'TemplateInstallations', {
      tableName: controlPlaneTableName(stage, 'template-installations'),
      partitionKey: { name: 'organisation_id', type: dynamodb.AttributeType.STRING },
      // `<workspace_key>#<template_key>`: a template is installed into a workspace, and
      // two workspaces installing the same template are two independent lifecycles.
      sortKey: { name: 'workspace_template', type: dynamodb.AttributeType.STRING },
      ...common,
    });

    // Aurora clusters that host many tenants at once, for the shared/low-cost plans.
    // Unlike every other table here, rows are written by an operator bootstrap script
    // rather than by a request path — a shared cluster is platform infrastructure that
    // outlives the tenants placed on it, so it is not created per organisation.
    this.sharedClusters = new dynamodb.Table(this, 'SharedClusters', {
      tableName: controlPlaneTableName(stage, 'shared-clusters'),
      partitionKey: { name: 'shared_cluster_id', type: dynamodb.AttributeType.STRING },
      ...common,
    });

    // Every outbound email's wording, editable without a deployment. Resolved on each
    // send rather than at enqueue, which is what makes an edit take effect on the next
    // message — including one already sitting on the notifications queue.
    this.emailTemplates = new dynamodb.Table(this, 'EmailTemplates', {
      tableName: controlPlaneTableName(stage, 'email-templates'),
      partitionKey: { name: 'template_key', type: dynamodb.AttributeType.STRING },
      ...common,
    });

    // What was actually sent, and what became of it. The only table here with a TTL: a
    // send log is for diagnosing this week's delivery, not for keeping a permanent
    // record of every address the platform has ever mailed.
    this.emailLog = new dynamodb.Table(this, 'EmailLog', {
      tableName: controlPlaneTableName(stage, 'email-log'),
      partitionKey: { name: 'message_id', type: dynamodb.AttributeType.STRING },
      timeToLiveAttribute: 'expires_at',
      ...common,
    });

    // A bounce webhook knows the provider's message id and nothing of ours. Without
    // this index, acting on one would mean scanning every message ever sent.
    this.emailLog.addGlobalSecondaryIndex({
      indexName: 'by-provider-id',
      partitionKey: { name: 'provider_message_id', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // Keyed on `<provider>:<routeKey>` — our WhatsApp number id, our Slack team+app —
    // and **never** on a sender. Keying on the sender would make this table a directory
    // of every end customer's phone number across every tenant, in the one place §2.25's
    // erasure machinery cannot reach: erasure runs per tenant database, and this is not
    // one. See §2.29.
    //
    // The row holds an organisation id and a channel key, and nothing about the person on
    // the other end. Everything that decides whether a given sender may be answered lives
    // in the tenant's own database, which is why ingress forwards everything that is
    // signature-valid.
    this.channelEndpoints = new dynamodb.Table(this, 'ChannelEndpoints', {
      tableName: controlPlaneTableName(stage, 'channel-endpoints'),
      partitionKey: { name: 'endpoint_key', type: dynamodb.AttributeType.STRING },
      ...common,
    });

    new CfnOutput(this, 'TenantRegistryTableName', { value: this.tenantRegistry.tableName });
    new CfnOutput(this, 'MembershipsTableName', { value: this.memberships.tableName });
  }

  /** Environment variables the API, worker and provisioning task all need. */
  get tableEnvironment(): Record<string, string> {
    return {
      CONTROL_PLANE_TABLE_ORGANISATIONS: this.organisations.tableName,
      CONTROL_PLANE_TABLE_MEMBERSHIPS: this.memberships.tableName,
      CONTROL_PLANE_TABLE_USERS: this.users.tableName,
      CONTROL_PLANE_TABLE_INVITATIONS: this.invitations.tableName,
      CONTROL_PLANE_TABLE_API_KEYS: this.apiKeys.tableName,
      CONTROL_PLANE_TABLE_TENANT_REGISTRY: this.tenantRegistry.tableName,
      CONTROL_PLANE_TABLE_PROVISIONING_JOBS: this.provisioningJobs.tableName,
      CONTROL_PLANE_TABLE_TENANT_USAGE_DAILY: this.tenantUsageDaily.tableName,
      CONTROL_PLANE_TABLE_TEMPLATE_INSTALLATIONS: this.templateInstallations.tableName,
      CONTROL_PLANE_TABLE_SHARED_CLUSTERS: this.sharedClusters.tableName,
      CONTROL_PLANE_TABLE_EMAIL_TEMPLATES: this.emailTemplates.tableName,
      CONTROL_PLANE_TABLE_EMAIL_LOG: this.emailLog.tableName,
      CONTROL_PLANE_TABLE_CHANNEL_ENDPOINTS: this.channelEndpoints.tableName,
    };
  }
}

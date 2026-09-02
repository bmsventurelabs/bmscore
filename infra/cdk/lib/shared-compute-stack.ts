/**
 * Shared application plane (plan.md §1) — CloudFront → ALB → Fargate.
 *
 * The whole point of the architecture is that this tier is tenant-agnostic: one web
 * service, one API service, one worker fleet serving every organisation
 * (plan.md line 89, "Do not create separate API/worker deployments per tenant").
 * Tenancy is resolved per request by TenantRuntime, not by routing.
 *
 * Five services now, not three. `apps/egress` (§2.27, §2.28) is the only one placed in
 * the egress subnets and the only one carrying `egressSecurityGroup` — that placement
 * and that group are what keep internet access and tenant-database reach in different
 * processes. `apps/ingress` receives webhooks and stays isolated, because receiving
 * needs no egress. `infra/cdk/test/egress.test.ts` asserts both.
 */
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import type * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as appscaling from 'aws-cdk-lib/aws-applicationautoscaling';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';
import type * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import type { Construct } from 'constructs';
import type { BmsCoreConfig } from './config.js';
import type { MessagingStack } from './messaging-stack.js';
import type { AuthStack } from './auth-stack.js';
import type { ControlPlaneStack } from './control-plane-stack.js';

export interface SharedComputeStackProps extends StackProps {
  config: BmsCoreConfig;
  vpc: ec2.IVpc;
  cluster: ecs.ICluster;
  appSecurityGroup: ec2.ISecurityGroup;
  albSecurityGroup: ec2.ISecurityGroup;
  /** Absent from `tenantDbSecurityGroup`'s ingress rules, and that is the point (§2.28). */
  egressSecurityGroup: ec2.ISecurityGroup;
  /** The one subnet group with a NAT route. Only `apps/egress` belongs here. */
  egressSubnets: ec2.SubnetSelection;
  controlPlane: ControlPlaneStack;
  auth: AuthStack;
  messaging: MessagingStack;
  provisioningStateMachine: sfn.IStateMachine;
  /** Installs a starter template into an active tenant (plan.md §39). */
  templateInstallStateMachine: sfn.IStateMachine;
  apiImage: ecs.ContainerImage;
  webImage: ecs.ContainerImage;
  workerImage: ecs.ContainerImage;
  egressImage: ecs.ContainerImage;
  ingressImage: ecs.ContainerImage;
}

/**
 * Service sizing, derived from the Stage B load test (`docs/load-test-results.md`).
 *
 * plan.md line 2634 requires these to come from measurement rather than invention, so
 * each is stated with what it was derived from — including the ones deliberately left
 * where they were, because "no evidence to change this" is also a result.
 *
 * The measurement, briefly: one API task at 0.5 vCPU served ~120 req/s with p95 42 ms,
 * and bent at ~218 req/s where p95 reached 203 ms. API CPU tracked that curve exactly,
 * rising 15% -> 85%. Aurora never exceeded 5 ACU of a 16 ACU ceiling with commit latency
 * flat at 0.78 ms. **The database was never the constraint; one task's CPU was.**
 *
 * Against the agreed target — roughly 20 organisations and 200 concurrent users, about
 * 40 req/s at one action every five seconds — a single task already has ~3x headroom.
 * So none of this is a capacity change. It is an availability change: every service ran
 * `desiredCount: 1`, which makes one task failing a total outage and every deployment a
 * gap in service, at 33% CPU utilisation.
 */
const SIZING = {
  /**
   * Two tasks minimum, so losing one degrades rather than ends the service, and a
   * deployment has somewhere to shift traffic. Not derived from throughput — one task
   * covers the target — but from there being one of it.
   */
  apiMinTasks: 2,
  workerMinTasks: 2,
  webMinTasks: 2,
  /**
   * Egress carries no state and does no work of its own — it is an HTTP shim in front
   * of other people's APIs — so two is redundancy, not capacity.
   */
  egressMinTasks: 2,
  /**
   * Two, and the reason is Slack rather than load.
   *
   * A provider that fails to get a 200 in three seconds retries and then disables the
   * endpoint — for every tenant on it. A single task means a deployment or a crash is a
   * window in which that can happen.
   */
  ingressMinTasks: 2,

  /**
   * Ceilings, not targets. 10x the agreed target is ~400 req/s, which needs 3-4 tasks
   * at the measured ~120 req/s each; 6 leaves room above that without allowing a
   * runaway to scale into a bill nobody chose.
   */
  apiMaxTasks: 6,
  workerMaxTasks: 4,
  webMaxTasks: 4,
  egressMaxTasks: 4,
  ingressMaxTasks: 6,

  /**
   * Scale out at 60% CPU. The knee sat between 47% and 77% CPU, so 60% is inside the
   * region where latency is still flat — a target set at 80% would only add capacity
   * after users had already felt it.
   */
  cpuTargetPercent: 60,

  /**
   * ALB requests per task per minute: 100 req/s x 60, well under the measured ~120 req/s
   * comfortable ceiling. CPU alone is a lagging signal for a burst; request count leads it.
   */
  apiRequestsPerTarget: 6_000,

  /**
   * Memory, left where it was — and worth recording *why*, because the measurement said
   * to lower it and Fargate says it cannot be lowered.
   *
   * At 85% CPU the API task used 25% of its 1024 MiB, so it looked over-provisioned on
   * the axis that was not the constraint. But Fargate only accepts discrete CPU/memory
   * pairs, and 512 CPU units (0.5 vCPU) has a *minimum* of 1024 MiB. Setting 512 fails
   * validation outright:
   *
   *     Cpu 512 is not compatible with Memory 512 for Fargate
   *
   * So the headroom is imposed by the platform rather than chosen by us, and there is no
   * saving here to take. Dropping to 256 CPU to unlock 512 MiB would halve the one
   * resource that *is* the bottleneck, to save roughly a third of a cent an hour.
   */
  apiMemoryMiB: 1024,
  workerMemoryMiB: 512,
  webMemoryMiB: 512,
  egressMemoryMiB: 512,
  ingressMemoryMiB: 512,

  /**
   * CPU unchanged at 512 (0.5 vCPU) for the API. It *is* the constraint, so the
   * temptation is to raise it — but scaling out is what the measurement supports:
   * throughput scaled almost perfectly to 50 VUs, so more tasks convert directly into
   * more capacity, and they also buy the redundancy a bigger single task does not.
   */
  apiCpu: 512,
  workerCpu: 256,
  webCpu: 256,
  egressCpu: 256,
  ingressCpu: 256,
} as const;

/**
 * Every control-plane table an application task may reach.
 *
 * A list rather than six chained calls because the set had already drifted once:
 * `sharedClusters` arrived with the shared-plan work and the grants were never
 * extended, so on a real deployment every trial, free and starter signup returned 500
 * on `dynamodb:GetItem`. Locally it worked, because DynamoDB Local ignores IAM
 * entirely — there is no environment short of AWS where that bug is visible.
 *
 * Keeping it as data means the compiler can assert it covers every table
 * `ControlPlaneStack` declares — see `_GrantsAreComplete` below — so adding a table
 * forces a decision about who may reach it instead of silently granting nobody.
 */
export const GRANTED_CONTROL_PLANE_TABLES = [
  'organisations',
  'memberships',
  'users',
  'invitations',
  'apiKeys',
  'tenantRegistry',
  'provisioningJobs',
  'tenantUsageDaily',
  'templateInstallations',
  'sharedClusters',
] as const satisfies readonly ControlPlaneTableName[];

/**
 * Control-plane tables no application task may reach, and why.
 *
 * This list exists so that "nobody" is a *decision* rather than an omission. The check
 * below demands every table appear in one list or the other, and without somewhere to
 * record a deliberate refusal the only way to satisfy it would be to grant access that
 * nothing needs.
 *
 * Both entries belong to email, and both are reached by `apps/email-sender` — a Lambda
 * with **no VPC attachment**, granted directly in `MessagingStack`. An API task that
 * could read them would gain nothing: it cannot send email (there is no egress), and it
 * publishes to a queue instead. `email-log` in particular is a list of every address the
 * platform has mailed, which is exactly the sort of thing worth not granting by reflex.
 *
 * Stage 4's settings UI will want to *edit* `email-templates`, and that is when the
 * entry moves — with a route to justify it.
 *
 * `channel-endpoints` is here for a different reason, and it is the interesting one. Two
 * things need it and neither wants the blanket grant: `apps/ingress` reads exactly this
 * one table and nothing else, and the API writes it when a channel is published. Both are
 * granted explicitly below — the pattern `TenantProvisioningStack` uses, where naming the
 * three tables a role may touch is the whole point.
 *
 * Putting it in `GRANTED_CONTROL_PLANE_TABLES` would have been one line and would have
 * given the web tier and the provisioning task read-write access to the map of every
 * customer-facing address on the platform, for no reason at all.
 */
export const UNGRANTED_CONTROL_PLANE_TABLES = [
  'emailTemplates',
  'emailLog',
  'channelEndpoints',
] as const satisfies readonly ControlPlaneTableName[];

/**
 * The table-valued fields of ControlPlaneStack, derived rather than restated.
 *
 * Adding a table to that stack widens this type, so the list above stops satisfying it
 * until the new table is placed — the compiler asks the question before the test does.
 */
type ControlPlaneTableName = NonNullable<
  {
    [K in keyof ControlPlaneStack]: ControlPlaneStack[K] extends dynamodb.Table ? K : never;
  }[keyof ControlPlaneStack]
>;

/**
 * Fails to compile if a control-plane table is not in the list above.
 *
 * `satisfies` alone only checks that each entry is a real table; it says nothing about
 * the ones left out, which is precisely how `sharedClusters` went ungranted. This
 * resolves to `never` when every table appears in one of the two lists above, and to the
 * missing name when one does not — so the error names the table nobody decided about.
 */
type UnplacedControlPlaneTables = Exclude<
  ControlPlaneTableName,
  (typeof GRANTED_CONTROL_PLANE_TABLES)[number] | (typeof UNGRANTED_CONTROL_PLANE_TABLES)[number]
>;
type EveryControlPlaneTableIsPlaced<T extends never> = T;
export type _GrantsAreComplete = EveryControlPlaneTableIsPlaced<UnplacedControlPlaneTables>;

export class SharedComputeStack extends Stack {
  readonly distribution: cloudfront.Distribution;
  readonly loadBalancer: elbv2.ApplicationLoadBalancer;
  /**
   * Exposed for ObservabilityStack, which needs the real constructs rather than
   * hand-written metric dimensions: `service.metricCpuUtilization()` cannot drift from
   * the service it was taken from, whereas a `ServiceName` string quietly can.
   */
  readonly apiService: ecs.FargateService;
  readonly webService: ecs.FargateService;
  readonly workerService: ecs.FargateService;
  readonly egressService: ecs.FargateService;
  readonly ingressService: ecs.FargateService;
  readonly apiTargetGroup: elbv2.ApplicationTargetGroup;
  readonly webTargetGroup: elbv2.ApplicationTargetGroup;

  constructor(scope: Construct, id: string, props: SharedComputeStackProps) {
    super(scope, id, props);
    const { config } = props;

    const logGroup = (name: string) =>
      new logs.LogGroup(this, `${name}Logs`, {
        logGroupName: `/bmscore/${config.stage}/${name.toLowerCase()}`,
        retention: config.isEphemeral ? logs.RetentionDays.ONE_WEEK : logs.RetentionDays.ONE_MONTH,
        removalPolicy: config.removalPolicy,
      });

    const baseEnvironment: Record<string, string> = {
      BMSCORE_STAGE: config.stage,
      BMSCORE_RUNTIME_MODE: 'aws',
      AWS_REGION: config.region,
      NODE_ENV: 'production',
      LOG_LEVEL: config.isEphemeral ? 'debug' : 'info',
      ...props.controlPlane.tableEnvironment,
    };

    // Cloud Map, for the same reason web reaches api that way: the ALB is
    // internet-facing and these tasks have no route to it. A literal rather than a
    // token because the namespace name is `config.stage`, known at synth time — which
    // also keeps SharedCompute from taking a construct dependency on its own service.
    const egressBaseUrl = `http://egress.bmscore-${config.stage}.local:3000`;

    // -----------------------------------------------------------------
    // API service
    // -----------------------------------------------------------------
    const apiTaskDef = new ecs.FargateTaskDefinition(this, 'ApiTaskDef', {
      family: `bmscore-${config.stage}-api`,
      cpu: SIZING.apiCpu,
      memoryLimitMiB: SIZING.apiMemoryMiB,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.ARM64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
    });

    apiTaskDef.addContainer('api', {
      image: props.apiImage,
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'api', logGroup: logGroup('Api') }),
      portMappings: [{ containerPort: 3000, protocol: ecs.Protocol.TCP }],
      environment: {
        ...baseEnvironment,
        PORT: '3000',
        ...props.auth.authEnvironment,
        TENANT_PROVISIONING_STATE_MACHINE_ARN: props.provisioningStateMachine.stateMachineArn,
        TEMPLATE_INSTALL_STATE_MACHINE_ARN: props.templateInstallStateMachine.stateMachineArn,
        WORKFLOW_QUEUE_URL: props.messaging.workflowQueue.queueUrl,
        WORKFLOW_QUEUE_ARN: props.messaging.workflowQueue.queueArn,
        // Connectors, channels and MCP all leave through here. Its presence is also
        // what makes the connector tool appear in an agent's tool list at all — a
        // deployment without it offers the agent fewer tools rather than a tool that
        // fails when the model reaches for it (`tool-registry.ts`).
        EGRESS_BASE_URL: egressBaseUrl,
        // Invitations are the first thing in the API that causes an email. The task
        // publishes and forgets — it has no egress and cannot reach a mail provider,
        // which is the whole point of the queue (§2.15).
        NOTIFICATIONS_QUEUE_URL: props.messaging.notificationsQueue.queueUrl,
        // Where an invitation link points. Set per stage once a domain exists; until
        // then the CloudFront domain is not known at synth time and the API falls back
        // to its own default, which is wrong in a way that is visible in the email
        // rather than wrong in a way that silently sends people nowhere.
        ...(process.env.APP_URL ? { APP_URL: process.env.APP_URL } : {}),
        SCHEDULER_GROUP_NAME: props.messaging.scheduleGroupName,
        SCHEDULER_EXECUTION_ROLE_ARN: props.messaging.schedulerExecutionRole.roleArn,
        // Empty values are omitted so the application falls back to its own defaults
        // rather than being handed an empty string to parse.
        ...(config.bedrockAllowedModels
          ? { BEDROCK_ALLOWED_MODELS: config.bedrockAllowedModels }
          : {}),
        ...(config.bedrockDefaultModel
          ? { BEDROCK_DEFAULT_MODEL: config.bedrockDefaultModel }
          : {}),
      },
      healthCheck: {
        command: [
          'CMD-SHELL',
          'node -e "fetch(\'http://127.0.0.1:3000/health\').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"',
        ],
        interval: Duration.seconds(30),
        timeout: Duration.seconds(5),
        retries: 3,
        startPeriod: Duration.seconds(30),
      },
    });

    this.grantControlPlaneAccess(apiTaskDef.taskRole, props);
    this.grantTenantBucketAccess(apiTaskDef.taskRole, props);
    // Agent runs stream from the API in Phase 3; the worker takes over in Phase 4.
    this.grantBedrockAccess(apiTaskDef.taskRole, props);
    // The API publishes record events (RecordEngine runs in this process) and creates
    // the EventBridge schedules behind scheduled triggers.
    props.messaging.workflowQueue.grantSendMessages(apiTaskDef.taskRole);
    // Send only. The API must not consume from the notifications queue: rendering and
    // delivery belong to the Lambda outside the VPC, and a task that could take
    // messages off this queue could silently swallow somebody's invitation.
    props.messaging.notificationsQueue.grantSendMessages(apiTaskDef.taskRole);
    this.grantSchedulerAccess(apiTaskDef.taskRole, props);
    props.provisioningStateMachine.grantStartExecution(apiTaskDef.taskRole);
    props.templateInstallStateMachine.grantStartExecution(apiTaskDef.taskRole);

    const apiService = new ecs.FargateService(this, 'ApiService', {
      serviceName: `bmscore-${config.stage}-api`,
      cluster: props.cluster,
      taskDefinition: apiTaskDef,
      desiredCount: SIZING.apiMinTasks,
      assignPublicIp: false,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [props.appSecurityGroup],
      // Gives in-flight requests time to finish and TenantConnectionManager.drain()
      // time to close pools before SIGKILL (plan.md line 523).
      minHealthyPercent: 100,
      circuitBreaker: { rollback: true },
      cloudMapOptions: {
        name: 'api',
        dnsRecordType: servicediscovery.DnsRecordType.A,
        dnsTtl: Duration.seconds(15),
      },
    });

    // -----------------------------------------------------------------
    // Web service
    // -----------------------------------------------------------------
    const webTaskDef = new ecs.FargateTaskDefinition(this, 'WebTaskDef', {
      family: `bmscore-${config.stage}-web`,
      cpu: SIZING.webCpu,
      memoryLimitMiB: SIZING.webMemoryMiB,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.ARM64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
    });

    webTaskDef.addContainer('web', {
      image: props.webImage,
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'web', logGroup: logGroup('Web') }),
      portMappings: [{ containerPort: 3000, protocol: ecs.Protocol.TCP }],
      environment: {
        NODE_ENV: 'production',
        PORT: '3000',
        BMSCORE_STAGE: config.stage,
        AWS_REGION: config.region,
        // The web tier calls Cognito server-side on the browser's behalf (plan.md §8),
        // so these stay server-only — no PUBLIC_ prefix, never shipped to the client.
        COGNITO_USER_POOL_ID: props.auth.userPool.userPoolId,
        COGNITO_CLIENT_ID: props.auth.userPoolClient.userPoolClientId,
        // Cloud Map private DNS. `localhost` would be the web task itself — in
        // awsvpc networking each task has its own network namespace, so the web
        // container calling localhost:3000 reaches its own renderer, gets a 404
        // for /api and fails every server-side API call.
        API_BASE_URL: `http://api.bmscore-${config.stage}.local:3000`,
      },
    });

    const webService = new ecs.FargateService(this, 'WebService', {
      serviceName: `bmscore-${config.stage}-web`,
      cluster: props.cluster,
      taskDefinition: webTaskDef,
      desiredCount: SIZING.webMinTasks,
      assignPublicIp: false,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [props.appSecurityGroup],
      minHealthyPercent: 100,
      circuitBreaker: { rollback: true },
    });

    // -----------------------------------------------------------------
    // Worker service — no load balancer target; it is not request-driven.
    // -----------------------------------------------------------------
    const workerTaskDef = new ecs.FargateTaskDefinition(this, 'WorkerTaskDef', {
      family: `bmscore-${config.stage}-worker`,
      cpu: SIZING.workerCpu,
      memoryLimitMiB: SIZING.workerMemoryMiB,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.ARM64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
    });

    workerTaskDef.addContainer('worker', {
      image: props.workerImage,
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'worker', logGroup: logGroup('Worker') }),
      environment: {
        ...baseEnvironment,
        PORT: '3001',
        WORKFLOW_QUEUE_URL: props.messaging.workflowQueue.queueUrl,
        EGRESS_BASE_URL: egressBaseUrl,
        ...(config.bedrockAllowedModels
          ? { BEDROCK_ALLOWED_MODELS: config.bedrockAllowedModels }
          : {}),
        ...(config.bedrockDefaultModel
          ? { BEDROCK_DEFAULT_MODEL: config.bedrockDefaultModel }
          : {}),
      },
    });

    this.grantControlPlaneAccess(workerTaskDef.taskRole, props);
    this.grantTenantBucketAccess(workerTaskDef.taskRole, props);
    // The worker consumes the queue, and republishes from tenant outboxes during
    // reconciliation — so it both receives and sends.
    props.messaging.workflowQueue.grantConsumeMessages(workerTaskDef.taskRole);
    props.messaging.workflowQueue.grantSendMessages(workerTaskDef.taskRole);
    // Phase 3 left agent runs in the API process (Appendix C7). Workflows run them from
    // here now, so the worker needs the same model access the API has.
    this.grantBedrockAccess(workerTaskDef.taskRole, props);

    const workerService = new ecs.FargateService(this, 'WorkerService', {
      serviceName: `bmscore-${config.stage}-worker`,
      cluster: props.cluster,
      taskDefinition: workerTaskDef,
      desiredCount: SIZING.workerMinTasks,
      assignPublicIp: false,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [props.appSecurityGroup],
      minHealthyPercent: 0,
      circuitBreaker: { rollback: true },
    });

    // -----------------------------------------------------------------
    // Connector application credentials
    // -----------------------------------------------------------------
    //
    // The OAuth *app* credentials — a Xero client id and secret, a Sage client id and
    // secret. Per deployment, not per tenant: they identify bmscore to the provider, and
    // every organisation's connection is authorised against the same app.
    //
    // Deliberately distinct from `bmscore/<stage>/connector/<organisationId>/<provider>`,
    // which holds a *tenant's* access and refresh tokens and is written by egress at run
    // time. This one is written by an operator and only read.
    //
    // Created holding placeholders and filled in afterwards, exactly as
    // `NotificationsStack` does with the Resend key: a Xero client secret cannot be
    // minted by CloudFormation, so the alternative is a stack that will not deploy until
    // somebody has a developer account. An unfilled secret leaves the adapter unbuilt,
    // and `resolveAllowedConnectors` then fails the deployment *loudly* if the allowlist
    // names it — which is the right failure, and far better than a connector that
    // silently 401s on an agent's first question.
    //
    // Injected whole rather than field by field, so adding a provider is an adapter file,
    // an allowlist entry and a key in this secret — with no CDK change.
    // The key connector and channel credentials are encrypted under (§2.28).
    //
    // One key for the platform, not one per tenant: a key per tenant would be a thousand
    // keys at a dollar a month each, and it would buy nothing here — separation between
    // tenants is enforced by the **encryption context** bound to every ciphertext
    // (`{organisationId, provider}`), which a wrong caller cannot satisfy.
    //
    // Rotation is on. It re-keys new encryptions only; existing ciphertexts stay
    // decryptable under the old backing key, which is why `credential_key_id` is stored
    // alongside — a re-encryption sweep can find what is stale without reconnecting
    // anybody.
    const credentialKey = new kms.Key(this, 'ConnectorCredentialKey', {
      alias: `alias/bmscore-${config.stage}-connector-credentials`,
      description: 'Encrypts connector and channel credentials held in tenant databases',
      enableKeyRotation: true,
      removalPolicy: config.removalPolicy,
      pendingWindow: config.removalPolicy === RemovalPolicy.DESTROY ? Duration.days(7) : undefined,
    });

    // The key `apps/ingress` signs reply tickets with and `apps/egress` verifies them
    // against (`packages/channels/src/reply-ticket.ts`).
    //
    // Generated rather than placeholdered — unlike the connector app credentials, nothing
    // outside this platform needs to know it, so there is nobody for an operator to fetch
    // it from. `generateSecretString` means it exists and is strong from the first deploy.
    //
    // Injected into both task definitions through ECS `secrets`, so neither task carries a
    // Secrets Manager grant for it: the *execution* role resolves it at task start, and
    // the value never appears in a task definition that `ecs:DescribeTaskDefinition` can
    // read.
    const replyTicketSecret = new secretsmanager.Secret(this, 'ChannelReplyTicketKey', {
      secretName: `bmscore/${config.stage}/channel/reply-ticket`,
      description: 'HMAC key binding a channel reply to the sender who wrote in',
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
      removalPolicy: config.removalPolicy,
    });

    const connectorAppSecret = new secretsmanager.Secret(this, 'ConnectorAppSecret', {
      secretName: `bmscore/${config.stage}/connector-apps`,
      description:
        'OAuth client id and secret per connector provider, e.g. ' +
        '{"XERO_CLIENT_ID":"...","XERO_CLIENT_SECRET":"..."}',
      secretObjectValue: {},
      removalPolicy: config.removalPolicy,
    });

    // -----------------------------------------------------------------
    // Egress service — the only task in this platform with a route to the internet.
    // -----------------------------------------------------------------
    //
    // Three things about this block are load-bearing, and all three are easy to undo by
    // accident:
    //
    //   1. `securityGroups: [props.egressSecurityGroup]`, never `appSecurityGroup`.
    //      The app group may reach every tenant Aurora cluster on 5432. A process
    //      holding that *and* general internet access is the exfiltration path
    //      invariant 9 denies. This is the reason the group exists.
    //   2. `vpcSubnets: props.egressSubnets`. It is the only service placed there.
    //   3. No `grantControlPlaneAccess`, and no tenant secret prefix. Egress is
    //      stateless: the caller supplies organisation, operation and arguments, and
    //      egress resolves one connector credential and makes one call. It cannot read
    //      the tenant registry, so it cannot discover a database to reach even if
    //      something later gave it a route.
    const egressTaskDef = new ecs.FargateTaskDefinition(this, 'EgressTaskDef', {
      family: `bmscore-${config.stage}-egress`,
      cpu: SIZING.egressCpu,
      memoryLimitMiB: SIZING.egressMemoryMiB,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.ARM64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
    });

    egressTaskDef.addContainer('egress', {
      image: props.egressImage,
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'egress', logGroup: logGroup('Egress') }),
      portMappings: [{ containerPort: 3000, protocol: ecs.Protocol.TCP }],
      environment: {
        BMSCORE_STAGE: config.stage,
        BMSCORE_RUNTIME_MODE: 'aws',
        AWS_REGION: config.region,
        NODE_ENV: 'production',
        LOG_LEVEL: config.isEphemeral ? 'debug' : 'info',
        PORT: '3000',
        // Deliberately *not* `...baseEnvironment`: that spreads every control-plane
        // table name. Egress is granted none of them, and handing it the names invites
        // somebody to add the grant to make an experiment work.
        ...(config.connectorAllowlist ? { CONNECTOR_ALLOWLIST: config.connectorAllowlist } : {}),
        CONNECTOR_CREDENTIAL_KEY_ID: credentialKey.keyArn,
      },
      // ECS resolves this at task start and hands it to the process as one variable, so
      // the client secret is never in the task definition — which is readable by anyone
      // holding `ecs:DescribeTaskDefinition`. Same reasoning as the email webhook's
      // signing key not being a Lambda environment variable.
      secrets: {
        CONNECTOR_APP_CREDENTIALS: ecs.Secret.fromSecretsManager(connectorAppSecret),
        CHANNEL_REPLY_TICKET_KEY: ecs.Secret.fromSecretsManager(replyTicketSecret),
      },
      healthCheck: {
        command: [
          'CMD-SHELL',
          'node -e "fetch(\'http://127.0.0.1:3000/health\').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"',
        ],
        interval: Duration.seconds(30),
        timeout: Duration.seconds(5),
        retries: 3,
        startPeriod: Duration.seconds(30),
      },
    });

    // Encrypt and decrypt, and **nothing that reads a store**. KMS holds no ciphertext,
    // so this grant lets egress transform blobs it is handed and gives it no way to find
    // one — which is the whole reason the credentials moved out of Secrets Manager.
    credentialKey.grantEncryptDecrypt(egressTaskDef.taskRole);

    const egressService = new ecs.FargateService(this, 'EgressService', {
      serviceName: `bmscore-${config.stage}-egress`,
      cluster: props.cluster,
      taskDefinition: egressTaskDef,
      desiredCount: SIZING.egressMinTasks,
      assignPublicIp: false,
      vpcSubnets: props.egressSubnets,
      securityGroups: [props.egressSecurityGroup],
      minHealthyPercent: 100,
      circuitBreaker: { rollback: true },
      cloudMapOptions: {
        name: 'egress',
        dnsRecordType: servicediscovery.DnsRecordType.A,
        dnsTtl: Duration.seconds(15),
      },
    });

    // -----------------------------------------------------------------
    // Ingress service — the public front door for messaging webhooks.
    // -----------------------------------------------------------------
    //
    // **Isolated subnets, `appSecurityGroup`, no egress.** Receiving a webhook needs no
    // route out: this service verifies a signature, reads one control-plane table and
    // sends to a queue. It is the most publicly exposed thing in the platform and the
    // least capable, which is the whole reason the queue is in the path.
    //
    // Three grants and no more. In particular **not** `grantControlPlaneAccess`, which
    // hands over all ten tables read-write — `TenantProvisioningStack` names its three
    // tables explicitly for the same reason and this follows it.
    const ingressTaskDef = new ecs.FargateTaskDefinition(this, 'IngressTaskDef', {
      family: `bmscore-${config.stage}-ingress`,
      cpu: SIZING.ingressCpu,
      memoryLimitMiB: SIZING.ingressMemoryMiB,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.ARM64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
    });

    ingressTaskDef.addContainer('ingress', {
      image: props.ingressImage,
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'ingress', logGroup: logGroup('Ingress') }),
      portMappings: [{ containerPort: 3000, protocol: ecs.Protocol.TCP }],
      environment: {
        BMSCORE_STAGE: config.stage,
        BMSCORE_RUNTIME_MODE: 'aws',
        AWS_REGION: config.region,
        NODE_ENV: 'production',
        LOG_LEVEL: config.isEphemeral ? 'debug' : 'info',
        PORT: '3000',
        WORKFLOW_QUEUE_URL: props.messaging.workflowQueue.queueUrl,
        // The table *name*, which is not access — the grant below is. Named individually
        // rather than spreading `tableEnvironment`, so nothing here hints at nine other
        // tables this task cannot read.
        CONTROL_PLANE_TABLE_CHANNEL_ENDPOINTS: props.controlPlane.channelEndpoints.tableName,
        ...(config.channelAllowlist ? { CHANNEL_ALLOWLIST: config.channelAllowlist } : {}),
      },
      secrets: {
        // The same key egress verifies with. One secret, two tasks, resolved by each
        // task's execution role at start — so the signing key is in neither task
        // definition and neither task role can read it from Secrets Manager.
        CHANNEL_REPLY_TICKET_KEY: ecs.Secret.fromSecretsManager(replyTicketSecret),
      },
      healthCheck: {
        command: [
          'CMD-SHELL',
          'node -e "fetch(\'http://127.0.0.1:3000/health\').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"',
        ],
        interval: Duration.seconds(30),
        timeout: Duration.seconds(5),
        retries: 3,
        startPeriod: Duration.seconds(30),
      },
    });

    // Grant one: the platform signing secrets. Per provider, never per tenant — a Meta
    // app secret is a property of the app — which is why this task holds no tenant
    // credential of any kind.
    ingressTaskDef.taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
        resources: [
          `arn:aws:secretsmanager:${config.region}:${this.account}:secret:bmscore/${config.stage}/channel/*`,
        ],
      }),
    );
    // Grant two: one control-plane table, read-only.
    props.controlPlane.channelEndpoints.grantReadData(ingressTaskDef.taskRole);
    // Grant three: send, never consume. A task that could take messages off this queue
    // could silently swallow a customer's message, and the consumer is the worker.
    props.messaging.workflowQueue.grantSendMessages(ingressTaskDef.taskRole);

    const ingressService = new ecs.FargateService(this, 'IngressService', {
      serviceName: `bmscore-${config.stage}-ingress`,
      cluster: props.cluster,
      taskDefinition: ingressTaskDef,
      desiredCount: SIZING.ingressMinTasks,
      assignPublicIp: false,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [props.appSecurityGroup],
      // 100, unlike the worker: a deployment must not create a window in which a provider
      // fails to reach us and starts its retry-then-disable clock.
      minHealthyPercent: 100,
      circuitBreaker: { rollback: true },
    });

    // -----------------------------------------------------------------
    // Load balancer
    // -----------------------------------------------------------------
    this.loadBalancer = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
      loadBalancerName: `bmscore-${config.stage}`,
      vpc: props.vpc,
      internetFacing: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      securityGroup: props.albSecurityGroup,
    });

    const listener = this.loadBalancer.addListener('HttpListener', {
      port: 80,
      protocol: elbv2.ApplicationProtocol.HTTP,
      // Ingress is already authorised on the shared group in NetworkStack; letting the
      // listener add its own rule would recreate the cross-stack cycle.
      open: false,
    });

    const webTargetGroup = listener.addTargets('WebTarget', {
      port: 3000,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targets: [webService],
      healthCheck: { path: '/', healthyHttpCodes: '200-399', interval: Duration.seconds(30) },
      deregistrationDelay: Duration.seconds(30),
    });

    const apiTargetGroup = listener.addTargets('ApiTarget', {
      priority: 10,
      conditions: [elbv2.ListenerCondition.pathPatterns(['/api/*', '/health', '/health/*'])],
      port: 3000,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targets: [apiService],
      healthCheck: { path: '/health', healthyHttpCodes: '200', interval: Duration.seconds(30) },
      // Long enough for in-flight requests to complete during a deploy.
      deregistrationDelay: Duration.seconds(30),
    });

    // Priority 20. 10 is the API; web is the default action, so `/webhooks/*` needs a
    // rule of its own or it would be served by the Next.js app. No new CloudFront
    // behaviour is required: the default one already forwards all methods and all viewer
    // headers with caching disabled, which is exactly what a signed webhook needs.
    const ingressTargetGroup = listener.addTargets('IngressTarget', {
      priority: 20,
      conditions: [elbv2.ListenerCondition.pathPatterns(['/webhooks/*'])],
      port: 3000,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targets: [ingressService],
      healthCheck: { path: '/health', healthyHttpCodes: '200', interval: Duration.seconds(30) },
      deregistrationDelay: Duration.seconds(30),
    });

    // -----------------------------------------------------------------
    // Autoscaling (plan.md line 2634: "SQS scaling rules")
    // -----------------------------------------------------------------
    //
    // The worker scales on *queue depth*, not CPU, and the load test is why. At 60
    // workflow events a minute the worker sat at 11% CPU with the queue empty — it
    // spends its time long-polling, not computing. A CPU-targeted policy would
    // therefore never fire, however deep the backlog grew, because a worker blocked on
    // ReceiveMessage looks exactly like an idle one.
    //
    // Backlog per task is the signal that actually leads: it rises the moment producers
    // outpace consumers, before any resource metric moves.
    const workerScaling = workerService.autoScaleTaskCount({
      minCapacity: SIZING.workerMinTasks,
      maxCapacity: SIZING.workerMaxTasks,
    });

    workerScaling.scaleOnMetric('WorkerQueueBacklog', {
      metric: props.messaging.workflowQueue.metricApproximateNumberOfMessagesVisible({
        period: Duration.minutes(1),
        statistic: 'Maximum',
      }),
      // Steps are deliberately coarse. FIFO ordering is per message group (tenant +
      // record), so extra tasks only help when the backlog spans many groups — which is
      // the case worth scaling for, and is what a large backlog implies.
      scalingSteps: [
        { upper: 10, change: 0 },
        { lower: 50, change: +1 },
        { lower: 500, change: +2 },
      ],
      adjustmentType: appscaling.AdjustmentType.CHANGE_IN_CAPACITY,
      cooldown: Duration.minutes(2),
      evaluationPeriods: 2,
    });

    // CPU as a second signal, for the case queue depth cannot see: a small number of
    // genuinely expensive runs — an agent step calling Bedrock — that keeps tasks busy
    // without the queue ever growing.
    workerScaling.scaleOnCpuUtilization('WorkerCpu', {
      targetUtilizationPercent: SIZING.cpuTargetPercent,
      scaleInCooldown: Duration.minutes(5),
      scaleOutCooldown: Duration.minutes(1),
    });

    const apiScaling = apiService.autoScaleTaskCount({
      minCapacity: SIZING.apiMinTasks,
      maxCapacity: SIZING.apiMaxTasks,
    });

    // Request count leads CPU. The load test showed API CPU tracking load closely, but
    // a burst arrives before CPU has averaged up to meet it, and ECS scaling takes
    // minutes to land a task. Both are wired: whichever notices first wins.
    apiScaling.scaleOnRequestCount('ApiRequests', {
      requestsPerTarget: SIZING.apiRequestsPerTarget,
      targetGroup: apiTargetGroup,
      scaleInCooldown: Duration.minutes(5),
      scaleOutCooldown: Duration.minutes(1),
    });

    // Ingress scales on request count and not on CPU, and the reason is the deadline
    // rather than the load. Verifying an HMAC and putting a message on a queue is cheap,
    // so CPU would still look idle at the point where queueing delay starts eating into
    // a provider's three-second budget — and a provider that times out retries, then
    // disables the endpoint for every tenant on it. Request count is what leads that.
    const ingressScaling = ingressService.autoScaleTaskCount({
      minCapacity: SIZING.ingressMinTasks,
      maxCapacity: SIZING.ingressMaxTasks,
    });

    ingressScaling.scaleOnRequestCount('IngressRequests', {
      // Higher per task than the API's 6,000: this handler does no database work and no
      // model call, so a task absorbs far more of it before latency moves.
      requestsPerTarget: 30_000,
      targetGroup: ingressTargetGroup,
      scaleInCooldown: Duration.minutes(5),
      scaleOutCooldown: Duration.minutes(1),
    });

    apiScaling.scaleOnCpuUtilization('ApiCpu', {
      targetUtilizationPercent: SIZING.cpuTargetPercent,
      // Scale out fast, scale in slowly. Removing a task too eagerly after a lull costs
      // a cold start on the next burst; keeping one a few minutes longer costs cents.
      scaleInCooldown: Duration.minutes(5),
      scaleOutCooldown: Duration.minutes(1),
    });

    const webScaling = webService.autoScaleTaskCount({
      minCapacity: SIZING.webMinTasks,
      maxCapacity: SIZING.webMaxTasks,
    });

    // The web tier is a thin renderer that scales for redundancy, not throughput.
    // The 0.05%-CPU-under-full-API-load figure this sizing came from was measured
    // against the previous SvelteKit renderer; it has not been re-measured since
    // the move to Next.js, so treat it as an assumption rather than a result.
    webScaling.scaleOnCpuUtilization('WebCpu', {
      targetUtilizationPercent: SIZING.cpuTargetPercent,
      scaleInCooldown: Duration.minutes(5),
      scaleOutCooldown: Duration.minutes(1),
    });

    // -----------------------------------------------------------------
    // CloudFront — one distribution, two behaviours, one origin domain.
    // Same-origin means no CORS and no cross-site cookie problems for the
    // session the web tier sets.
    // -----------------------------------------------------------------
    const origin = new origins.LoadBalancerV2Origin(this.loadBalancer, {
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
      readTimeout: Duration.seconds(60),
    });

    this.distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: `bmscore ${config.stage}`,
      defaultBehavior: {
        origin,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        // SvelteKit renders per-request HTML; caching it would serve one user's page
        // to another.
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER,
      },
      additionalBehaviors: {
        '/api/*': {
          origin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          // Must forward Authorization, which ALL_VIEWER does.
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER,
        },
        '/_app/immutable/*': {
          origin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          // SvelteKit content-hashes these; they are safe to cache hard.
          cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        },
      },
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      enableLogging: false,
    });

    this.apiService = apiService;
    this.webService = webService;
    this.workerService = workerService;
    this.egressService = egressService;
    this.ingressService = ingressService;
    this.apiTargetGroup = apiTargetGroup;
    this.webTargetGroup = webTargetGroup;

    new CfnOutput(this, 'DistributionDomainName', {
      value: `https://${this.distribution.distributionDomainName}`,
      description: 'Public entry point for the bmscore platform',
    });
    new CfnOutput(this, 'LoadBalancerDnsName', { value: this.loadBalancer.loadBalancerDnsName });
  }

  /**
   * Control-plane access for a task role. Deliberately table-scoped: an application
   * task has no business reading arbitrary DynamoDB tables, and tenant secrets are
   * granted by prefix so one task cannot enumerate another stage's secrets.
   */
  private grantControlPlaneAccess(role: iam.IRole, props: SharedComputeStackProps): void {
    for (const table of GRANTED_CONTROL_PLANE_TABLES) {
      props.controlPlane[table].grantReadWriteData(role);
    }

    role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
        resources: [
          `arn:aws:secretsmanager:${props.config.region}:${this.account}:secret:bmscore/${props.config.stage}/tenant/*`,
        ],
      }),
    );
  }

  /**
   * Object access to the per-tenant file buckets (plan.md §19).
   *
   * Scoped by the `bms-<stage>-tnt-*` prefix that `tenantBucketName()` produces, so a
   * task can reach the tenant buckets of its own stage and nothing else — not another
   * stage's, and not any other bucket in the account.
   *
   * The API only ever signs URLs and reads metadata; the bytes travel directly between
   * the browser and S3. `s3:ListBucket` is deliberately absent — nothing in the file
   * service enumerates a bucket, and withholding it means a bug cannot turn into a
   * listing of every file a tenant owns.
   */
  private grantTenantBucketAccess(role: iam.IRole, props: SharedComputeStackProps): void {
    role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ['s3:PutObject', 's3:GetObject', 's3:DeleteObject'],
        resources: [`arn:aws:s3:::bms-${props.config.stage}-tnt-*/*`],
      }),
    );
  }

  /**
   * EventBridge Scheduler management for scheduled workflow triggers (plan.md §32).
   *
   * Two grants, and the second is the one that is easy to miss. Creating a schedule
   * means handing Scheduler a role to assume when it fires, so the caller needs
   * `iam:PassRole` on that execution role as well as the `scheduler:*` actions. Without
   * it `CreateSchedule` fails with an AccessDenied naming the *execution* role rather
   * than the caller — the same misleading shape as the Bedrock grant below.
   *
   * `PassRole` is scoped to the single role MessagingStack created. A wildcard here
   * would let the API hand Scheduler any role in the account.
   */
  private grantSchedulerAccess(role: iam.IRole, props: SharedComputeStackProps): void {
    const group = props.messaging.scheduleGroupName;

    role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: [
          'scheduler:CreateSchedule',
          'scheduler:UpdateSchedule',
          'scheduler:DeleteSchedule',
          'scheduler:GetSchedule',
        ],
        resources: [`arn:aws:scheduler:${props.config.region}:${this.account}:schedule/${group}/*`],
      }),
    );

    role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ['iam:PassRole'],
        resources: [props.messaging.schedulerExecutionRole.roleArn],
        conditions: { StringEquals: { 'iam:PassedToService': 'scheduler.amazonaws.com' } },
      }),
    );
  }

  /**
   * Bedrock model invocation for the agent runtime (plan.md §23-§24).
   *
   * **Two resource forms are required, and missing either fails at run time with an
   * AccessDenied that names an ARN nobody wrote down.**
   *
   * The models are invoked through `global.*` system-defined inference profiles, and
   * AWS authorises those against *both* the profile and the foundation model behind it.
   * For a global profile the foundation-model ARN has an **empty region** — AWS routes
   * the request to whichever region has capacity, so no single region can be named.
   * The regional form is granted alongside it because the request itself is made
   * against the af-south-1 endpoint.
   *
   * Scoped to Anthropic models rather than `*`: this account can invoke the family the
   * allowlist draws from and nothing else. Widening the catalogue to another publisher
   * means widening this deliberately.
   */
  private grantBedrockAccess(role: iam.IRole, props: SharedComputeStackProps): void {
    role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
        resources: [
          // The inference profile, in the region the call is made against.
          `arn:aws:bedrock:${props.config.region}:${this.account}:inference-profile/global.anthropic.*`,
          // The foundation model behind it — regional form...
          `arn:aws:bedrock:${props.config.region}::foundation-model/anthropic.*`,
          // ...and the empty-region form that global routing requires.
          `arn:aws:bedrock:::foundation-model/anthropic.*`,
        ],
      }),
    );

    // The fourth gate, beyond the three plan.md C9 lists. Bedrock checks the account's
    // Marketplace subscription for the model on every invoke, and refuses without this
    // with an AccessDeniedException that reads like a Bedrock IAM problem and is not
    // fixed by the grant above. Verified against the live account: with it, four
    // Anthropic models answer; without it, all four are denied.
    role.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ['aws-marketplace:ViewSubscriptions'],
        resources: ['*'],
      }),
    );
  }
}

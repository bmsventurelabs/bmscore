/**
 * Shared application plane (plan.md §1) — CloudFront → ALB → Fargate.
 *
 * The whole point of the architecture is that this tier is tenant-agnostic: one web
 * service, one API service, one worker fleet serving every organisation
 * (plan.md line 89, "Do not create separate API/worker deployments per tenant").
 * Tenancy is resolved per request by TenantRuntime, not by routing.
 */
import { CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import type * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as appscaling from 'aws-cdk-lib/aws-applicationautoscaling';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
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
  controlPlane: ControlPlaneStack;
  auth: AuthStack;
  messaging: MessagingStack;
  provisioningStateMachine: sfn.IStateMachine;
  /** Installs a starter template into an active tenant (plan.md §39). */
  templateInstallStateMachine: sfn.IStateMachine;
  apiImage: ecs.ContainerImage;
  webImage: ecs.ContainerImage;
  workerImage: ecs.ContainerImage;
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
   * Ceilings, not targets. 10x the agreed target is ~400 req/s, which needs 3-4 tasks
   * at the measured ~120 req/s each; 6 leaves room above that without allowing a
   * runaway to scale into a bill nobody chose.
   */
  apiMaxTasks: 6,
  workerMaxTasks: 4,
  webMaxTasks: 4,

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

  /**
   * CPU unchanged at 512 (0.5 vCPU) for the API. It *is* the constraint, so the
   * temptation is to raise it — but scaling out is what the measurement supports:
   * throughput scaled almost perfectly to 50 VUs, so more tasks convert directly into
   * more capacity, and they also buy the redundancy a bigger single task does not.
   */
  apiCpu: 512,
  workerCpu: 256,
  webCpu: 256,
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
 */
export const UNGRANTED_CONTROL_PLANE_TABLES = [
  'emailTemplates',
  'emailLog',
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

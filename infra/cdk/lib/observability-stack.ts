/**
 * Observability — dashboards and alarms (plan.md §§49-51, §52, Phase 6 line 2643).
 *
 * Every threshold in this file is traceable to a measurement in
 * `docs/load-test-results.md`, or is explicitly labelled as a watch level with no
 * measurement behind it. That distinction is the point. Stage B's finding was that most
 * of what Phase 6 planned to tune did not need tuning, and the same discipline applies
 * to alarms: an alarm on an invented number is worse than no alarm, because it teaches
 * whoever is on call to ignore it.
 *
 * Two things shape the layout:
 *
 * 1. **Tenants do not exist at deploy time.** Aurora clusters are created by the
 *    provisioning state machine, one per organisation, long after this stack is
 *    deployed. They cannot be named here, so every tenant-database widget is a
 *    `SEARCH()` over the cluster-name prefixes in `@bmscore/shared`'s `naming.ts` — new
 *    tenants appear on the dashboards by themselves.
 * 2. **The signals that matter are not the ones the architecture expected.** Aurora is
 *    on these dashboards as a fleet view, not as the headline, because it was never the
 *    constraint. API task CPU was.
 */
import { CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import {
  controlPlaneTablePrefix,
  sharedClusterIdentifier,
  sharedClusterIdentifierPrefix,
  tenantClusterIdentifierPrefix,
} from '@bmscore/shared';
import { DEFAULT_SHARED_CLUSTER_ID } from '@bmscore/control-plane';
import type { Construct } from 'constructs';
import type { BmsCoreConfig } from './config.js';
import type { ControlPlaneStack } from './control-plane-stack.js';
import type { MessagingStack } from './messaging-stack.js';
import type { SharedComputeStack } from './shared-compute-stack.js';
import type { TenantProvisioningStack } from './tenant-provisioning-stack.js';

export interface ObservabilityStackProps extends StackProps {
  config: BmsCoreConfig;
  sharedCompute: SharedComputeStack;
  messaging: MessagingStack;
  controlPlane: ControlPlaneStack;
  tenantProvisioning: TenantProvisioningStack;
}

/**
 * Alarm thresholds, each with the measurement it came from.
 *
 * Stated as one object rather than inline so the question "where did this number come
 * from?" has a single place to be answered — and so that a number with no answer is
 * conspicuous.
 */
const THRESHOLDS = {
  /**
   * Any 5xx at all, sustained across two windows.
   *
   * Stage B ran 120,536 requests and returned **zero** 5xx. The baseline is not "low",
   * it is zero, so a threshold above zero would be inventing tolerance the system has
   * never needed. Two consecutive windows rather than one, because a task being replaced
   * during a deploy can produce a brief handful and does not need waking anyone.
   */
  api5xxPerPeriod: 0,

  /**
   * p95 latency at the ALB, in seconds.
   *
   * Measured: 42 ms p95 at 120 req/s, still flat; 203 ms at 218 req/s, which is the knee;
   * 639 ms at saturation. 250 ms is just past the knee — the point where the system has
   * demonstrably stopped absorbing load rather than the point where users give up.
   *
   * Note this is the ALB's view, not the browser's. Stage B measured a ~400 ms floor
   * from CloudFront and the public internet to Cape Town, which is geography and will
   * not move; alarming on the client-side number would alarm on distance.
   */
  apiLatencyP95Seconds: 0.25,

  /**
   * ECS CPU, percent.
   *
   * Autoscaling targets 60% and the measured saturation point was 85%. Sitting at 80%
   * for fifteen minutes therefore means scaling did not happen or did not help — the
   * alarm is about the scaling policy failing, not about load being high.
   */
  serviceCpuPercent: 80,

  /**
   * Age of the oldest queued message, in seconds.
   *
   * Stage B: backlog 0 and oldest-message-age 0 throughout, at 60 events/minute. The
   * number chosen is the queue's own visibility timeout (5 minutes) — past it, a message
   * has had a full handler's worth of time and is either being redelivered or nothing is
   * consuming. Depth is deliberately *not* alarmed: the CRUD run produced a legitimate
   * 32-message backlog from outbox traffic that cleared itself.
   */
  queueOldestMessageSeconds: 300,

  /**
   * Anything in the dead-letter queue.
   *
   * A message reaches it only after five failed deliveries. Nothing reached a second
   * delivery in Stage B, let alone a fifth, so one message here is a real defect.
   */
  dlqMessages: 0,

  /**
   * Connections to a *shared* Aurora cluster.
   *
   * This is the one number with no measurement behind it, and it is here precisely
   * because of that. `docs/load-test-results.md` §6 lists many-tenant connection pressure
   * as unmeasured: the run used two tenants, and pools are per tenant, not per cluster.
   * A shared cluster is where that risk lands.
   *
   * 150 is arithmetic, not measurement: the default pool is 5 connections per tenant per
   * process, and the API and worker services scale to 6 and 4 tasks, so ten processes ×
   * 5 = 50 connections per active tenant. 150 is three tenants at full stretch — a level
   * that says "go and look at max_connections on this cluster before onboarding more",
   * not a level that says the cluster is failing.
   *
   * Replace this the day a many-tenant test exists. Until then it is a tripwire, and the
   * comment is the honest version of what it means.
   */
  sharedClusterConnections: 150,
} as const;

/** Five minutes, the period nearly everything here is evaluated over. */
const PERIOD = Duration.minutes(5);

export class ObservabilityStack extends Stack {
  readonly alarmTopic: sns.Topic;

  constructor(scope: Construct, id: string, props: ObservabilityStackProps) {
    super(scope, id, props);
    const { config, sharedCompute, messaging, controlPlane, tenantProvisioning } = props;
    const stage = config.stage;

    // -----------------------------------------------------------------
    // Where alarms go
    // -----------------------------------------------------------------
    this.alarmTopic = new sns.Topic(this, 'AlarmTopic', {
      topicName: `bmscore-${stage}-alarms`,
      displayName: `bmscore ${stage} alarms`,
    });

    if (config.alarmEmail) {
      this.alarmTopic.addSubscription(new subscriptions.EmailSubscription(config.alarmEmail));
    }

    const alarmAction = new cwActions.SnsAction(this.alarmTopic);

    /**
     * Every alarm both notifies on the way in *and* on the way out. An alarm that only
     * tells you when something broke leaves you refreshing a console to find out whether
     * it recovered.
     */
    const alarm = (
      alarmId: string,
      options: {
        metric: cloudwatch.IMetric;
        threshold: number;
        evaluationPeriods: number;
        comparisonOperator?: cloudwatch.ComparisonOperator;
        treatMissingData?: cloudwatch.TreatMissingData;
        description: string;
      },
    ): cloudwatch.Alarm => {
      const created = new cloudwatch.Alarm(this, alarmId, {
        alarmName: `bmscore-${stage}-${alarmId}`,
        alarmDescription: options.description,
        metric: options.metric,
        threshold: options.threshold,
        evaluationPeriods: options.evaluationPeriods,
        comparisonOperator:
          options.comparisonOperator ?? cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        // Absence of data is the normal state for most of these — no requests means no
        // latency samples, an empty queue publishes nothing. Treating that as a breach
        // would alarm on a quiet Sunday.
        treatMissingData: options.treatMissingData ?? cloudwatch.TreatMissingData.NOT_BREACHING,
      });
      created.addAlarmAction(alarmAction);
      created.addOkAction(alarmAction);
      return created;
    };

    /**
     * A metric over resources that do not exist yet.
     *
     * `usingMetrics` is deliberately empty: a `SEARCH` expression resolves its own
     * metrics at render time, which is the only way a dashboard can show a tenant
     * provisioned an hour ago.
     *
     * **Dashboards only.** CloudWatch rejects `SEARCH` in an alarm outright —
     * `SEARCH is not supported on Metric Alarms` — and wrapping it in `MAX()` or `SUM()`
     * does not help, because the restriction is on the function appearing at all rather
     * than on the expression returning several series. Every alarm below therefore names
     * its metrics explicitly, which is why the shared-cluster alarm names one cluster.
     */
    const search = (expression: string, period = PERIOD): cloudwatch.MathExpression =>
      new cloudwatch.MathExpression({ expression, usingMetrics: {}, period });

    /**
     * The name prefix is **unquoted on purpose**, and this is the one piece of search
     * syntax worth a comment because getting it wrong fails silently.
     *
     * A quoted term in a CloudWatch search is an *exact* match on a token, not a prefix:
     * `"bms-dev-tnt-"` matches a cluster called exactly that, which is no cluster at all.
     * Unquoted, the same text is a prefix match and returns every tenant. Both forms are
     * accepted, both render a widget, and only one of them draws any lines — verified
     * against a live cluster with `get-metric-data` rather than by looking at a graph and
     * assuming an empty stage was the reason it was empty.
     *
     * `MetricName=` stays quoted: there an exact match is exactly what is wanted.
     */
    const rdsSearch = (metricName: string, prefix: string, stat: string): string =>
      `SEARCH('{AWS/RDS,DBClusterIdentifier} MetricName="${metricName}" ${prefix}', '${stat}', 60)`;

    /** Same rule, for the control-plane tables. */
    const dynamoSearch = (metricName: string, prefix: string): string =>
      `SUM(SEARCH('{AWS/DynamoDB,TableName} MetricName="${metricName}" ${prefix}', 'Sum', 300))`;

    // -----------------------------------------------------------------
    // Alarms — the front door
    // -----------------------------------------------------------------
    const api5xx = sharedCompute.apiTargetGroup.metrics.httpCodeTarget(
      elbv2.HttpCodeTarget.TARGET_5XX_COUNT,
      { period: PERIOD, statistic: 'Sum' },
    );

    alarm('api-5xx', {
      metric: api5xx,
      threshold: THRESHOLDS.api5xxPerPeriod,
      evaluationPeriods: 2,
      description:
        'The API returned 5xx responses in two consecutive five-minute windows. Stage B measured zero 5xx across 120,536 requests, so this is not noise.',
    });

    alarm('api-latency-p95', {
      metric: sharedCompute.apiTargetGroup.metrics.targetResponseTime({
        period: PERIOD,
        statistic: 'p95',
      }),
      threshold: THRESHOLDS.apiLatencyP95Seconds,
      evaluationPeriods: 2,
      description:
        'API p95 latency at the ALB is past the measured knee (203 ms at 218 req/s). The system has stopped absorbing load; check task count and CPU before anything else.',
    });

    for (const [name, targetGroup] of [
      ['api', sharedCompute.apiTargetGroup],
      ['web', sharedCompute.webTargetGroup],
    ] as const) {
      alarm(`${name}-unhealthy-targets`, {
        metric: targetGroup.metrics.unhealthyHostCount({
          period: Duration.minutes(1),
          statistic: 'Maximum',
        }),
        threshold: 0,
        // Three one-minute datapoints rather than one, because a task rolling during a
        // deploy legitimately fails health checks for a moment.
        evaluationPeriods: 3,
        description: `A ${name} task has been failing its health check for three minutes. With two tasks minimum this is degradation, not outage — but the second one is now carrying everything.`,
      });
    }

    for (const [name, service] of [
      ['api', sharedCompute.apiService],
      ['web', sharedCompute.webService],
    ] as const) {
      alarm(`${name}-cpu-saturated`, {
        metric: service.metricCpuUtilization({ period: PERIOD, statistic: 'Average' }),
        threshold: THRESHOLDS.serviceCpuPercent,
        evaluationPeriods: 3,
        description: `${name} CPU has been above ${THRESHOLDS.serviceCpuPercent}% for fifteen minutes, past the 60% scale-out target. Either autoscaling is not firing or it has hit its ceiling.`,
      });
    }

    // The worker deliberately has no CPU alarm. Stage B measured it at 75% CPU while
    // draining legitimate outbox traffic from an 18,000-write run — high CPU is what a
    // worker doing its job looks like. The signal that the worker is *not* keeping up is
    // the queue's oldest-message age, below.

    // -----------------------------------------------------------------
    // Alarms — the async spine
    // -----------------------------------------------------------------
    alarm('workflow-queue-stalled', {
      metric: messaging.workflowQueue.metricApproximateAgeOfOldestMessage({
        period: PERIOD,
        statistic: 'Maximum',
      }),
      threshold: THRESHOLDS.queueOldestMessageSeconds,
      evaluationPeriods: 2,
      description:
        'A workflow event has sat in the queue longer than one visibility timeout. Either no worker is consuming, or a handler is failing and the message is being redelivered.',
    });

    alarm('workflow-dlq-not-empty', {
      metric: messaging.workflowDlq.metricApproximateNumberOfMessagesVisible({
        period: PERIOD,
        statistic: 'Maximum',
      }),
      threshold: THRESHOLDS.dlqMessages,
      evaluationPeriods: 1,
      description:
        'A workflow event failed five deliveries and was parked. The message body names the tenant and the record; the DLQ retains it for 14 days.',
    });

    // -----------------------------------------------------------------
    // Alarms — provisioning
    // -----------------------------------------------------------------
    //
    // A failed provisioning run is a customer who signed up and has no platform. It is
    // the highest-consequence failure here and the least likely to be noticed from the
    // outside, because the signup itself returned 202.
    for (const [name, stateMachine, description] of [
      [
        'tenant-provisioning',
        tenantProvisioning.stateMachine,
        'A tenant provisioning run failed. The organisation exists and its database does not. Check the execution history, then `provisioning-jobs` for the failed step.',
      ],
      [
        'template-install',
        tenantProvisioning.templateInstallStateMachine,
        'A template install run failed. The tenant is live; a template it asked for is partly or not installed. Installs reconcile, so a retry is safe.',
      ],
      [
        'tenant-upgrade',
        tenantProvisioning.upgradeStateMachine,
        'A shared-to-dedicated upgrade failed. The tenant may still be pointed at the shared cluster, or at a half-restored dedicated one — check the registry before retrying.',
      ],
    ] as const) {
      alarm(`${name}-failed`, {
        metric: stateMachine.metricFailed({ period: PERIOD, statistic: 'Sum' }),
        threshold: 0,
        evaluationPeriods: 1,
        description,
      });
    }

    // -----------------------------------------------------------------
    // Alarms — the two things Stage B could not measure
    // -----------------------------------------------------------------
    /**
     * Named cluster, not a search, and the name is not a guess: every shared tenant is
     * placed on `DEFAULT_SHARED_CLUSTER_ID` today (`shared_clusters` exists so a pool can
     * be added later, but nothing writes a second row and there is no placement logic).
     *
     * The consequence is worth stating rather than hiding: **a second shared cluster
     * needs a second alarm.** That is the price of CloudWatch refusing search expressions
     * in alarms — the dashboard beside it does watch every shared cluster, because
     * dashboards may search.
     */
    alarm('shared-cluster-connections', {
      metric: new cloudwatch.Metric({
        namespace: 'AWS/RDS',
        metricName: 'DatabaseConnections',
        dimensionsMap: {
          DBClusterIdentifier: sharedClusterIdentifier(stage, DEFAULT_SHARED_CLUSTER_ID),
        },
        statistic: 'Maximum',
        period: PERIOD,
      }),
      threshold: THRESHOLDS.sharedClusterConnections,
      evaluationPeriods: 2,
      description:
        'The shared Aurora cluster is holding more connections than three fully-scaled tenants would explain. Many-tenant connection pressure is the one risk Stage B could not test — see docs/load-test-results.md §6.',
    });

    /**
     * Bedrock, watched on the account-wide aggregate rather than per model.
     *
     * Bedrock publishes each metric twice — once with a `ModelId` dimension and once with
     * no dimensions at all — which is what makes an alarm possible here without knowing
     * at deploy time which models an account may invoke. Confirmed against this account's
     * published metrics rather than assumed from documentation.
     *
     * Account-wide also means *not stage-scoped*: the metric carries no stage dimension,
     * so a dev stage sharing an account with production sees production's throttling.
     * That is a property of Bedrock quotas, which are the account's, not ours to filter.
     */
    alarm('bedrock-throttled', {
      metric: new cloudwatch.Metric({
        namespace: 'AWS/Bedrock',
        metricName: 'InvocationThrottles',
        statistic: 'Sum',
        period: PERIOD,
      }),
      threshold: 0,
      evaluationPeriods: 1,
      description:
        'Bedrock throttled model invocations. Every starter template opens with an agent step, so this stops workflows rather than slowing them. Agent throughput has never been load tested — this alarm is the first real signal.',
    });

    /**
     * The leading half of the same story.
     *
     * `InvocationThrottles` fires once the account is already being refused; this fires
     * while it is still being served. `EstimatedTPMQuotaUsage` is Bedrock's own estimate
     * of how much of the tokens-per-minute quota is in use, so 80% is "the next workflow
     * burst will start failing", not "something failed".
     *
     * Included because agent throughput is the largest unmeasured thing in the platform:
     * Bedrock was gated on this account until the day of the load test, so no agent load
     * test has ever run and there is no measured headroom to reason from.
     */
    alarm('bedrock-quota-pressure', {
      metric: new cloudwatch.Metric({
        namespace: 'AWS/Bedrock',
        metricName: 'EstimatedTPMQuotaUsage',
        statistic: 'Maximum',
        period: PERIOD,
      }),
      threshold: 80,
      evaluationPeriods: 2,
      description:
        'Bedrock token-per-minute quota usage has been above 80% for ten minutes. Agent steps are about to start being throttled; request a quota increase or spread the load.',
    });

    // -----------------------------------------------------------------
    // Alarms — control plane
    // -----------------------------------------------------------------
    //
    // On-demand DynamoDB still throttles: a table that has never seen traffic is
    // provisioned for a low burst, and a signup storm can outrun it. Every one of these
    // tables sits on the request path of something a user is waiting for.
    const controlPlanePrefix = controlPlaneTablePrefix(stage);

    /**
     * One alarm per direction rather than one for both, because a CloudWatch alarm may
     * reference at most ten metrics and there are seven tables. Splitting reads from
     * writes keeps each expression at seven and also makes the alarm that fires say
     * something: a read throttle is felt by everyone, a write throttle by whoever was
     * signing up or provisioning.
     */
    const controlPlaneTables = [
      controlPlane.organisations,
      controlPlane.memberships,
      controlPlane.tenantRegistry,
      controlPlane.provisioningJobs,
      controlPlane.tenantUsageDaily,
      controlPlane.templateInstallations,
      controlPlane.sharedClusters,
    ];

    for (const [direction, metricName] of [
      ['read', 'ReadThrottleEvents'],
      ['write', 'WriteThrottleEvents'],
    ] as const) {
      const usingMetrics = Object.fromEntries(
        controlPlaneTables.map((table, index) => [
          `t${index}`,
          table.metric(metricName, { statistic: 'Sum', period: PERIOD }),
        ]),
      );
      alarm(`control-plane-${direction}-throttled`, {
        metric: new cloudwatch.MathExpression({
          expression: Object.keys(usingMetrics).join(' + '),
          usingMetrics,
          period: PERIOD,
        }),
        threshold: 0,
        evaluationPeriods: 1,
        description: `A control-plane table throttled a ${direction}. Tenant resolution reads the registry on every request, so a read throttle is felt platform-wide rather than in one feature.`,
      });
    }

    // -----------------------------------------------------------------
    // Dashboard 1 — the platform
    // -----------------------------------------------------------------
    const platform = new cloudwatch.Dashboard(this, 'PlatformDashboard', {
      dashboardName: `bmscore-${stage}-platform`,
      // A default window wider than a deploy takes, so the graph a deploy is judged on
      // includes what came before it.
      defaultInterval: Duration.hours(3),
    });

    platform.addWidgets(
      new cloudwatch.TextWidget({
        markdown: [
          `# bmscore — ${stage}`,
          '',
          'Read this top-down: **the front door**, then **the async spine**, then **the databases**.',
          'That order is deliberate — Stage B found the constraint was API task CPU, not Aurora,',
          'so the database panels are a fleet view rather than the headline.',
          '',
          'Restoring a tenant: `docs/runbooks/aurora-tenant-restore.md`.',
        ].join('\n'),
        width: 24,
        height: 4,
      }),
    );

    platform.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Requests per minute (ALB)',
        left: [
          sharedCompute.apiTargetGroup.metrics.requestCount({
            period: PERIOD,
            label: 'api',
          }),
          sharedCompute.webTargetGroup.metrics.requestCount({
            period: PERIOD,
            label: 'web',
          }),
        ],
        width: 8,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'API latency (p50 / p95 / p99)',
        left: (['p50', 'p95', 'p99'] as const).map((stat) =>
          sharedCompute.apiTargetGroup.metrics.targetResponseTime({
            period: PERIOD,
            statistic: stat,
            label: stat,
          }),
        ),
        leftAnnotations: [
          {
            value: THRESHOLDS.apiLatencyP95Seconds,
            label: 'p95 alarm — past the measured knee',
            color: cloudwatch.Color.RED,
          },
          { value: 0.042, label: 'Stage B p95 at 120 req/s', color: cloudwatch.Color.GREY },
        ],
        width: 8,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Errors and unhealthy targets',
        left: [
          api5xx.with({ label: 'api 5xx' }),
          sharedCompute.apiTargetGroup.metrics.httpCodeTarget(
            elbv2.HttpCodeTarget.TARGET_4XX_COUNT,
            { period: PERIOD, statistic: 'Sum', label: 'api 4xx' },
          ),
          sharedCompute.loadBalancer.metrics.httpCodeElb(elbv2.HttpCodeElb.ELB_5XX_COUNT, {
            period: PERIOD,
            statistic: 'Sum',
            label: 'elb 5xx (no target answered)',
          }),
        ],
        right: [
          sharedCompute.apiTargetGroup.metrics.unhealthyHostCount({
            period: PERIOD,
            label: 'api unhealthy',
          }),
          sharedCompute.webTargetGroup.metrics.unhealthyHostCount({
            period: PERIOD,
            label: 'web unhealthy',
          }),
        ],
        width: 8,
        height: 6,
      }),
    );

    platform.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Service CPU — the measured constraint',
        left: [
          sharedCompute.apiService.metricCpuUtilization({ period: PERIOD, label: 'api' }),
          sharedCompute.webService.metricCpuUtilization({ period: PERIOD, label: 'web' }),
          sharedCompute.workerService.metricCpuUtilization({ period: PERIOD, label: 'worker' }),
        ],
        leftAnnotations: [
          { value: 60, label: 'scale-out target', color: cloudwatch.Color.ORANGE },
          { value: 85, label: 'measured saturation', color: cloudwatch.Color.RED },
        ],
        width: 12,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Service memory',
        left: [
          sharedCompute.apiService.metricMemoryUtilization({ period: PERIOD, label: 'api' }),
          sharedCompute.webService.metricMemoryUtilization({ period: PERIOD, label: 'web' }),
          sharedCompute.workerService.metricMemoryUtilization({ period: PERIOD, label: 'worker' }),
        ],
        width: 12,
        height: 6,
      }),
    );

    platform.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Workflow queue — depth and age',
        left: [
          messaging.workflowQueue.metricApproximateNumberOfMessagesVisible({
            period: PERIOD,
            label: 'visible',
          }),
          messaging.workflowQueue.metricApproximateNumberOfMessagesNotVisible({
            period: PERIOD,
            label: 'in flight',
          }),
          messaging.workflowDlq.metricApproximateNumberOfMessagesVisible({
            period: PERIOD,
            label: 'dead letter',
            color: cloudwatch.Color.RED,
          }),
        ],
        right: [
          messaging.workflowQueue.metricApproximateAgeOfOldestMessage({
            period: PERIOD,
            label: 'oldest message (s)',
          }),
        ],
        rightAnnotations: [
          {
            value: THRESHOLDS.queueOldestMessageSeconds,
            label: 'one visibility timeout',
            color: cloudwatch.Color.RED,
          },
        ],
        width: 12,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Workflow throughput',
        left: [
          messaging.workflowQueue.metricNumberOfMessagesSent({ period: PERIOD, label: 'enqueued' }),
          messaging.workflowQueue.metricNumberOfMessagesDeleted({
            period: PERIOD,
            label: 'handled',
          }),
        ],
        width: 12,
        height: 6,
      }),
    );

    platform.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Agent runs (Bedrock, account-wide)',
        left: [
          search(`SUM(SEARCH('{AWS/Bedrock,ModelId} MetricName="Invocations"', 'Sum', 300))`).with({
            label: 'invocations',
          }),
          search(
            `SUM(SEARCH('{AWS/Bedrock,ModelId} MetricName="InvocationClientErrors"', 'Sum', 300))`,
          ).with({ label: 'client errors' }),
          search(
            `SUM(SEARCH('{AWS/Bedrock,ModelId} MetricName="InvocationThrottles"', 'Sum', 300))`,
          ).with({ label: 'throttles', color: cloudwatch.Color.RED }),
        ],
        right: [
          search(
            `AVG(SEARCH('{AWS/Bedrock,ModelId} MetricName="InvocationLatency"', 'Average', 300))`,
          ).with({ label: 'latency (ms)' }),
        ],
        width: 8,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Tenant registry — the request-path table',
        // Singled out from the other six because every authenticated request reads it:
        // TenantRuntime resolves a tenant here before anything touches a tenant
        // database. Latency on this table is latency on everything, which the fleet-wide
        // panel beside it would average away.
        left: [
          controlPlane.tenantRegistry.metricSuccessfulRequestLatency({
            period: PERIOD,
            dimensionsMap: {
              TableName: controlPlane.tenantRegistry.tableName,
              Operation: 'GetItem',
            },
            label: 'GetItem latency (ms)',
          }),
        ],
        right: [
          controlPlane.tenantRegistry.metricConsumedReadCapacityUnits({
            period: PERIOD,
            label: 'read units',
          }),
        ],
        width: 8,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Control plane (DynamoDB)',
        left: [
          search(dynamoSearch('ConsumedReadCapacityUnits', controlPlanePrefix)).with({
            label: 'read units',
          }),
          search(dynamoSearch('ConsumedWriteCapacityUnits', controlPlanePrefix)).with({
            label: 'write units',
          }),
        ],
        right: [
          search(
            `${dynamoSearch('ReadThrottleEvents', controlPlanePrefix)} + ${dynamoSearch('WriteThrottleEvents', controlPlanePrefix)}`,
          ).with({ label: 'throttles', color: cloudwatch.Color.RED }),
        ],
        width: 8,
        height: 6,
      }),
    );

    platform.addWidgets(
      new cloudwatch.LogQueryWidget({
        title: 'Recent errors (API and worker)',
        logGroupNames: [`/bmscore/${stage}/api`, `/bmscore/${stage}/worker`],
        // The applications log structured JSON, so this filters on the level field
        // rather than grepping for the word "error" in prose.
        queryLines: [
          'fields @timestamp, service, level, msg, tenant_id, organisation_id, error',
          'filter level in ["error", "fatal"]',
          'sort @timestamp desc',
          'limit 50',
        ],
        width: 24,
        height: 8,
      }),
    );

    // -----------------------------------------------------------------
    // Dashboard 2 — tenants
    // -----------------------------------------------------------------
    //
    // Separate because it answers a different question. The platform dashboard asks "is
    // the service healthy"; this one asks "which tenant is doing that", which is the
    // question a siloed data plane makes answerable at all.
    const tenants = new cloudwatch.Dashboard(this, 'TenantDashboard', {
      dashboardName: `bmscore-${stage}-tenants`,
      defaultInterval: Duration.hours(6),
    });

    const dedicated = tenantClusterIdentifierPrefix(stage);
    const shared = sharedClusterIdentifierPrefix(stage);

    tenants.addWidgets(
      new cloudwatch.TextWidget({
        markdown: [
          `# bmscore tenants — ${stage}`,
          '',
          'Every series here is one Aurora cluster, discovered by name at render time:',
          `\`${dedicated}*\` is a dedicated tenant, \`${shared}*\` is a shared cluster carrying many.`,
          'A tenant provisioned five minutes ago appears without anyone editing a dashboard.',
          '',
          '**Capacity is not the thing to watch.** Stage B peaked at 5 ACU of a 16 ACU ceiling with',
          'commit latency flat at 0.78 ms. Connections on a *shared* cluster are the open risk.',
        ].join('\n'),
        width: 24,
        height: 5,
      }),
    );

    tenants.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Capacity (ACU) — dedicated tenants',
        left: [search(rdsSearch('ServerlessDatabaseCapacity', dedicated, 'Average'))],
        leftAnnotations: [
          { value: 5, label: 'Stage B peak, 200 VUs', color: cloudwatch.Color.GREY },
        ],
        width: 12,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Capacity (ACU) — shared clusters',
        left: [search(rdsSearch('ServerlessDatabaseCapacity', shared, 'Average'))],
        width: 12,
        height: 6,
      }),
    );

    tenants.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Connections — dedicated tenants',
        left: [search(rdsSearch('DatabaseConnections', dedicated, 'Maximum'))],
        width: 12,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Connections — shared clusters (the untested risk)',
        left: [search(rdsSearch('DatabaseConnections', shared, 'Maximum'))],
        leftAnnotations: [
          {
            value: THRESHOLDS.sharedClusterConnections,
            label: 'watch level — three tenants at full stretch',
            color: cloudwatch.Color.RED,
          },
        ],
        width: 12,
        height: 6,
      }),
    );

    tenants.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Commit latency (ms)',
        left: [
          search(rdsSearch('CommitLatency', dedicated, 'Average')),
          search(rdsSearch('CommitLatency', shared, 'Average')),
        ],
        leftAnnotations: [
          { value: 0.78, label: 'Stage B, flat under full load', color: cloudwatch.Color.GREY },
        ],
        width: 8,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Provisioning',
        left: [
          tenantProvisioning.stateMachine.metricStarted({ period: PERIOD, label: 'started' }),
          tenantProvisioning.stateMachine.metricSucceeded({ period: PERIOD, label: 'succeeded' }),
          tenantProvisioning.stateMachine.metricFailed({
            period: PERIOD,
            label: 'failed',
            color: cloudwatch.Color.RED,
          }),
        ],
        width: 8,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Template installs and upgrades',
        left: [
          tenantProvisioning.templateInstallStateMachine.metricSucceeded({
            period: PERIOD,
            label: 'installs succeeded',
          }),
          tenantProvisioning.templateInstallStateMachine.metricFailed({
            period: PERIOD,
            label: 'installs failed',
            color: cloudwatch.Color.RED,
          }),
          tenantProvisioning.upgradeStateMachine.metricSucceeded({
            period: PERIOD,
            label: 'upgrades succeeded',
          }),
          tenantProvisioning.upgradeStateMachine.metricFailed({
            period: PERIOD,
            label: 'upgrades failed',
            color: cloudwatch.Color.PURPLE,
          }),
        ],
        width: 8,
        height: 6,
      }),
    );

    tenants.addWidgets(
      new cloudwatch.LogQueryWidget({
        title: 'Slowest tenant-attributed requests',
        logGroupNames: [`/bmscore/${stage}/api`],
        queryLines: [
          'fields @timestamp, tenant_id, msg, duration_ms, status',
          'filter ispresent(duration_ms)',
          'sort duration_ms desc',
          'limit 25',
        ],
        width: 24,
        height: 8,
      }),
    );

    // -----------------------------------------------------------------
    // Outputs
    // -----------------------------------------------------------------
    const console_ = `https://${config.region}.console.aws.amazon.com/cloudwatch/home?region=${config.region}`;
    new CfnOutput(this, 'PlatformDashboardUrl', {
      value: `${console_}#dashboards:name=bmscore-${stage}-platform`,
    });
    new CfnOutput(this, 'TenantDashboardUrl', {
      value: `${console_}#dashboards:name=bmscore-${stage}-tenants`,
    });
    new CfnOutput(this, 'AlarmTopicArn', { value: this.alarmTopic.topicArn });
    new CfnOutput(this, 'AlarmEmail', {
      value: config.alarmEmail || '(none subscribed — deploy with -c alarmEmail=...)',
    });
  }
}

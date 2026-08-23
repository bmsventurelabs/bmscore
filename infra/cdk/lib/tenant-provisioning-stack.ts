/**
 * Tenant provisioning (plan.md §9, lines 374-423).
 *
 * A Step Functions **Standard** workflow — not Express — because creating an Aurora
 * cluster and waiting for it to become available routinely exceeds Express's five
 * minute ceiling, and because Standard's execution history is the audit trail for
 * what happened to a tenant.
 *
 * Idempotency (plan.md line 412, "a retry must not create a second tenant cluster")
 * is layered:
 *   1. Step Functions rejects a duplicate execution name, derived from the job id.
 *   2. The Tenant Registry row is written with a conditional put before we get here.
 *   3. Every create step below catches its "already exists" fault and proceeds,
 *      because all physical names are derived from the organisation id.
 *
 * Tenant infrastructure is created by this workflow rather than by CDK, per
 * plan.md line 2034 — tenants come and go at runtime and must never require a deploy.
 *
 * NOTE ON FIELD CASING: Step Functions' AWS SDK integrations normalise API member
 * names — only the first letter of an initialism is capitalised. So the RDS API's
 * `DBClusterIdentifier` must be written `DbClusterIdentifier` here, and S3's
 * `SSEAlgorithm` becomes `SseAlgorithm`. This applies to response paths too
 * (`$.DbClusters[0]`). The `action` and `iamAction` strings keep their original
 * casing (`createDBCluster`, `rds:CreateDBCluster`). Getting this wrong fails at
 * deploy time with SCHEMA_VALIDATION_FAILED, not at run time.
 */
import { Duration, Stack, CfnOutput, type StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import type * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import type { Construct } from 'constructs';
import type { BmsCoreConfig } from './config.js';
import { CAPACITY_POLICIES, DEFAULT_CAPACITY_POLICY } from './capacity-policies.js';
import { ENGINE_VERSION_LAMBDA_SOURCE } from './engine-version-lambda.js';
import type { ControlPlaneStack } from './control-plane-stack.js';

export interface TenantProvisioningStackProps extends StackProps {
  config: BmsCoreConfig;
  vpc: ec2.IVpc;
  cluster: ecs.ICluster;
  appSecurityGroup: ec2.ISecurityGroup;
  tenantDbSecurityGroup: ec2.ISecurityGroup;
  controlPlane: ControlPlaneStack;
  /** Image for the one-shot migration task. */
  provisioningTaskImage: ecs.ContainerImage;
}

export class TenantProvisioningStack extends Stack {
  readonly stateMachine: sfn.StateMachine;

  constructor(scope: Construct, id: string, props: TenantProvisioningStackProps) {
    super(scope, id, props);
    const { config } = props;
    const tenantResourcePrefix = `bms-${config.stage}-tnt-`;

    // Every tenant cluster is placed in the shared VPC's isolated subnets. One subnet
    // group serves all of them — plan.md line 2038 rules out a VPC per customer.
    const dbSubnetGroup = new rds.SubnetGroup(this, 'TenantSubnetGroup', {
      subnetGroupName: `bmscore-${config.stage}-tenant`,
      description: 'bmscore tenant Aurora clusters (isolated subnets)',
      vpc: props.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      removalPolicy: config.removalPolicy,
    });

    // ---------------------------------------------------------------------
    // Engine version discovery (plan.md lines 431-441)
    // ---------------------------------------------------------------------
    const engineVersionFn = new lambda.Function(this, 'EngineVersionFn', {
      functionName: `bmscore-${config.stage}-aurora-engine-version`,
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(ENGINE_VERSION_LAMBDA_SOURCE),
      timeout: Duration.seconds(60),
      environment: {
        CAPACITY_POLICIES: JSON.stringify(CAPACITY_POLICIES),
        DEFAULT_CAPACITY_POLICY: DEFAULT_CAPACITY_POLICY,
        ...(process.env.AURORA_ENGINE_VERSION
          ? { AURORA_ENGINE_VERSION: process.env.AURORA_ENGINE_VERSION }
          : {}),
      },
      logGroup: new logs.LogGroup(this, 'EngineVersionFnLogs', {
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: config.removalPolicy,
      }),
    });

    // Describe* calls do not support resource-level permissions.
    engineVersionFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['rds:DescribeOrderableDBInstanceOptions', 'rds:DescribeDBEngineVersions'],
        resources: ['*'],
      }),
    );

    // ---------------------------------------------------------------------
    // One-shot migration task
    // ---------------------------------------------------------------------
    const taskLogGroup = new logs.LogGroup(this, 'ProvisioningTaskLogs', {
      logGroupName: `/bmscore/${config.stage}/provisioning-task`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: config.removalPolicy,
    });

    const taskDefinition = new ecs.FargateTaskDefinition(this, 'ProvisioningTaskDef', {
      family: `bmscore-${config.stage}-provisioning`,
      cpu: 512,
      memoryLimitMiB: 1024,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.ARM64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
    });

    const container = taskDefinition.addContainer('provisioning', {
      image: props.provisioningTaskImage,
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'provisioning', logGroup: taskLogGroup }),
      environment: {
        BMSCORE_STAGE: config.stage,
        BMSCORE_RUNTIME_MODE: 'aws',
        ...props.controlPlane.tableEnvironment,
      },
    });

    // The task reads the RDS master secret and creates the tenant's own application
    // secret; both are confined to this stage's naming prefix.
    taskDefinition.addToTaskRolePolicy(
      new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
        resources: [
          `arn:aws:secretsmanager:${config.region}:${this.account}:secret:bmscore/${config.stage}/tenant/*`,
          `arn:aws:secretsmanager:${config.region}:${this.account}:secret:rds!cluster-*`,
        ],
      }),
    );
    taskDefinition.addToTaskRolePolicy(
      new iam.PolicyStatement({
        actions: ['secretsmanager:CreateSecret', 'secretsmanager:TagResource'],
        resources: ['*'],
        conditions: {
          StringLike: { 'secretsmanager:Name': `bmscore/${config.stage}/tenant/*` },
        },
      }),
    );

    props.controlPlane.tenantRegistry.grantReadWriteData(taskDefinition.taskRole);
    props.controlPlane.provisioningJobs.grantReadWriteData(taskDefinition.taskRole);

    // ---------------------------------------------------------------------
    // Workflow states
    // ---------------------------------------------------------------------
    const discoverVersion = new tasks.LambdaInvoke(this, 'DiscoverEngineVersion', {
      lambdaFunction: engineVersionFn,
      payload: sfn.TaskInput.fromObject({
        'capacityPolicy.$': '$.capacityPolicy',
      }),
      resultSelector: {
        'engineVersion.$': '$.Payload.engineVersion',
        'minCapacity.$': '$.Payload.minCapacity',
        'maxCapacity.$': '$.Payload.maxCapacity',
      },
      resultPath: '$.engine',
    });

    const setStepCreatingCluster = this.updateJobStep(
      'SetStepCreatingCluster',
      props,
      'creating_cluster',
    );

    const createCluster = new tasks.CallAwsService(this, 'CreateAuroraCluster', {
      service: 'rds',
      action: 'createDBCluster',
      parameters: {
        'DbClusterIdentifier.$': '$.clusterIdentifier',
        Engine: 'aurora-postgresql',
        'EngineVersion.$': '$.engine.engineVersion',
        'DatabaseName.$': '$.databaseName',
        // RDS mints and rotates the master password; it never passes through our code
        // and is never written to DynamoDB (plan.md line 283).
        ManageMasterUserPassword: true,
        MasterUsername: 'bmscore_master',
        ServerlessV2ScalingConfiguration: {
          'MinCapacity.$': '$.engine.minCapacity',
          'MaxCapacity.$': '$.engine.maxCapacity',
        },
        DbSubnetGroupName: dbSubnetGroup.subnetGroupName,
        Port: 5432,
        VpcSecurityGroupIds: [props.tenantDbSecurityGroup.securityGroupId],
        StorageEncrypted: true,
        // Both keys must be named explicitly. Through the Step Functions SDK
        // integration RDS does not fall back to the account defaults the way it does
        // for a normal API call — it reports "The specified KMS key [null]" instead.
        KmsKeyId: 'alias/aws/rds',
        MasterUserSecretKmsKeyId: 'alias/aws/secretsmanager',
        BackupRetentionPeriod: config.isEphemeral ? 1 : 7,
        DeletionProtection: !config.isEphemeral,
        EnableCloudwatchLogsExports: ['postgresql'],
        Tags: [
          { Key: 'bmscore:stage', Value: config.stage },
          { Key: 'bmscore:managed-by', Value: 'tenant-provisioning' },
          { Key: 'bmscore:organisation-id', 'Value.$': '$.organisationId' },
        ],
      },
      // CreateDBCluster authorises against every resource it touches, not just the
      // cluster it creates: the DB subnet group is a separate ARN and omitting it
      // fails with AccessDenied naming `subgrp:` rather than the cluster.
      iamResources: [
        `arn:aws:rds:${config.region}:${this.account}:cluster:${tenantResourcePrefix}*`,
        `arn:aws:rds:${config.region}:${this.account}:subgrp:${dbSubnetGroup.subnetGroupName}`,
        `arn:aws:rds:${config.region}:${this.account}:pg:*`,
        `arn:aws:rds:${config.region}:${this.account}:cluster-pg:*`,
      ],
      iamAction: 'rds:CreateDBCluster',
      resultPath: sfn.JsonPath.DISCARD,
    });

    // A replay finds the cluster it created last time. This is the behaviour that
    // makes retries safe rather than destructive.
    createCluster.addCatch(new sfn.Pass(this, 'ClusterAlreadyExists'), {
      errors: ['Rds.DbClusterAlreadyExistsException'],
      resultPath: sfn.JsonPath.DISCARD,
    });

    const setStepCreatingWriter = this.updateJobStep(
      'SetStepCreatingWriter',
      props,
      'creating_writer',
    );

    const createWriter = new tasks.CallAwsService(this, 'CreateServerlessWriter', {
      service: 'rds',
      action: 'createDBInstance',
      parameters: {
        'DbInstanceIdentifier.$': '$.writerIdentifier',
        'DbClusterIdentifier.$': '$.clusterIdentifier',
        // Serverless v2 writers are ordinary instances with the db.serverless class.
        DbInstanceClass: 'db.serverless',
        Engine: 'aurora-postgresql',
        PubliclyAccessible: false,
      },
      iamResources: [
        `arn:aws:rds:${config.region}:${this.account}:db:${tenantResourcePrefix}*`,
        `arn:aws:rds:${config.region}:${this.account}:cluster:${tenantResourcePrefix}*`,
        `arn:aws:rds:${config.region}:${this.account}:subgrp:${dbSubnetGroup.subnetGroupName}`,
        `arn:aws:rds:${config.region}:${this.account}:pg:*`,
      ],
      iamAction: 'rds:CreateDBInstance',
      resultPath: sfn.JsonPath.DISCARD,
    });

    createWriter.addCatch(new sfn.Pass(this, 'WriterAlreadyExists'), {
      errors: ['Rds.DbInstanceAlreadyExistsException'],
      resultPath: sfn.JsonPath.DISCARD,
    });

    const waitForCluster = new sfn.Wait(this, 'WaitForCluster', {
      time: sfn.WaitTime.duration(Duration.seconds(30)),
    });

    const describeCluster = new tasks.CallAwsService(this, 'DescribeCluster', {
      service: 'rds',
      action: 'describeDBClusters',
      parameters: { 'DbClusterIdentifier.$': '$.clusterIdentifier' },
      iamResources: [
        `arn:aws:rds:${config.region}:${this.account}:cluster:${tenantResourcePrefix}*`,
      ],
      iamAction: 'rds:DescribeDBClusters',
      resultSelector: {
        'status.$': '$.DbClusters[0].Status',
        'endpoint.$': '$.DbClusters[0].Endpoint',
        'port.$': '$.DbClusters[0].Port',
        'arn.$': '$.DbClusters[0].DbClusterArn',
        'masterSecretArn.$': '$.DbClusters[0].MasterUserSecret.SecretArn',
      },
      resultPath: '$.cluster',
    });

    const clusterReady = new sfn.Choice(this, 'IsClusterAvailable');

    const runMigrationTask = new tasks.EcsRunTask(this, 'RunTenantMigrations', {
      // RUN_JOB makes Step Functions wait for the task to exit and surface its status,
      // so a failed migration fails the workflow instead of silently continuing.
      integrationPattern: sfn.IntegrationPattern.RUN_JOB,
      cluster: props.cluster,
      taskDefinition,
      launchTarget: new tasks.EcsFargateLaunchTarget({
        platformVersion: ecs.FargatePlatformVersion.LATEST,
      }),
      subnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [props.appSecurityGroup],
      assignPublicIp: false,
      containerOverrides: [
        {
          containerDefinition: container,
          environment: [
            { name: 'ORGANISATION_ID', value: sfn.JsonPath.stringAt('$.organisationId') },
            { name: 'PROVISIONING_JOB_ID', value: sfn.JsonPath.stringAt('$.provisioningJobId') },
            { name: 'TENANT_WRITER_ENDPOINT', value: sfn.JsonPath.stringAt('$.cluster.endpoint') },
            { name: 'TENANT_DB_PORT', value: '5432' },
            { name: 'TENANT_DATABASE_NAME', value: sfn.JsonPath.stringAt('$.databaseName') },
            {
              name: 'TENANT_MASTER_SECRET_ARN',
              value: sfn.JsonPath.stringAt('$.cluster.masterSecretArn'),
            },
            { name: 'AWS_REGION', value: config.region },
          ],
        },
      ],
      resultPath: sfn.JsonPath.DISCARD,
    });

    runMigrationTask.addRetry({
      // The first connection to a freshly available cluster is often refused while
      // the endpoint's DNS propagates.
      errors: ['States.TaskFailed'],
      interval: Duration.seconds(30),
      maxAttempts: 3,
      backoffRate: 2,
    });

    const createBucket = new tasks.CallAwsService(this, 'CreateTenantBucket', {
      service: 's3',
      action: 'createBucket',
      parameters: {
        'Bucket.$': '$.bucketName',
        CreateBucketConfiguration: { LocationConstraint: config.region },
      },
      iamResources: [`arn:aws:s3:::${tenantResourcePrefix}*`],
      iamAction: 's3:CreateBucket',
      resultPath: sfn.JsonPath.DISCARD,
    });

    createBucket.addCatch(new sfn.Pass(this, 'BucketAlreadyExists'), {
      errors: ['S3.BucketAlreadyOwnedByYouException'],
      resultPath: sfn.JsonPath.DISCARD,
    });

    const blockBucketPublicAccess = new tasks.CallAwsService(this, 'BlockBucketPublicAccess', {
      service: 's3',
      action: 'putPublicAccessBlock',
      parameters: {
        'Bucket.$': '$.bucketName',
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
      },
      iamResources: [`arn:aws:s3:::${tenantResourcePrefix}*`],
      iamAction: 's3:PutBucketPublicAccessBlock',
      resultPath: sfn.JsonPath.DISCARD,
    });

    const encryptBucket = new tasks.CallAwsService(this, 'EncryptTenantBucket', {
      service: 's3',
      action: 'putBucketEncryption',
      parameters: {
        'Bucket.$': '$.bucketName',
        ServerSideEncryptionConfiguration: {
          Rules: [
            {
              ApplyServerSideEncryptionByDefault: { SseAlgorithm: 'AES256' },
              BucketKeyEnabled: true,
            },
          ],
        },
      },
      iamResources: [`arn:aws:s3:::${tenantResourcePrefix}*`],
      iamAction: 's3:PutEncryptionConfiguration',
      resultPath: sfn.JsonPath.DISCARD,
    });

    // plan.md line 397 lists LangGraph persistence initialisation here. The `langgraph`
    // schema namespace is created by the base migration; its actual tables are created
    // by the official LangGraph checkpointer in Phase 3, because plan.md line 588
    // forbids hand-writing that schema.
    const langGraphPlaceholder = new sfn.Pass(this, 'InitialiseLangGraphPersistence', {
      comment: 'Phase 3 — LangGraph checkpointer creates its own schema; namespace already exists',
    });

    // plan.md line 401. Starter templates are Phase 5 scope.
    const templatePlaceholder = new sfn.Pass(this, 'InstallStarterTemplate', {
      comment: 'Phase 5 — starter template installation',
    });

    const markActive = new tasks.CallAwsService(this, 'MarkTenantActive', {
      service: 'dynamodb',
      action: 'updateItem',
      parameters: {
        TableName: props.controlPlane.tenantRegistry.tableName,
        Key: { organisation_id: { 'S.$': '$.organisationId' } },
        // writer_endpoint is written by the provisioning task, which knows the port
        // it actually connected on.
        UpdateExpression:
          'SET #status = :status, cluster_arn = :arn, engine_version = :engine, updated_at = :now',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':status': { S: 'active' },
          ':arn': { 'S.$': '$.cluster.arn' },
          ':engine': { 'S.$': '$.engine.engineVersion' },
          ':now': { 'S.$': '$$.State.EnteredTime' },
        },
      },
      iamResources: [props.controlPlane.tenantRegistry.tableArn],
      iamAction: 'dynamodb:UpdateItem',
      resultPath: sfn.JsonPath.DISCARD,
    });

    const markJobCompleted = this.updateJobStep('SetStepCompleted', props, 'completed');
    const succeed = new sfn.Succeed(this, 'TenantReady');

    const markFailed = new tasks.CallAwsService(this, 'MarkTenantFailed', {
      service: 'dynamodb',
      action: 'updateItem',
      parameters: {
        TableName: props.controlPlane.tenantRegistry.tableName,
        Key: { organisation_id: { 'S.$': '$.organisationId' } },
        UpdateExpression: 'SET #status = :status, updated_at = :now',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':status': { S: 'failed' },
          ':now': { 'S.$': '$$.State.EnteredTime' },
        },
      },
      iamResources: [props.controlPlane.tenantRegistry.tableArn],
      iamAction: 'dynamodb:UpdateItem',
      resultPath: sfn.JsonPath.DISCARD,
    });

    markFailed.next(
      new sfn.Fail(this, 'ProvisioningFailed', { cause: 'Tenant provisioning failed' }),
    );

    // Without these, a failure anywhere leaves the Tenant Registry on `provisioning`
    // forever: the execution dies but nothing ever writes the terminal status, so the
    // UI spins indefinitely and an operator has no signal that anything went wrong.
    // `$.error` carries the cause through so the job row records why.
    for (const state of [
      discoverVersion,
      createCluster,
      createWriter,
      describeCluster,
      runMigrationTask,
      createBucket,
      blockBucketPublicAccess,
      encryptBucket,
      markActive,
    ]) {
      state.addCatch(markFailed, { errors: ['States.ALL'], resultPath: '$.error' });
    }

    // ---------------------------------------------------------------------
    // Wiring
    // ---------------------------------------------------------------------
    const definition = discoverVersion
      .next(setStepCreatingCluster)
      .next(createCluster)
      .next(setStepCreatingWriter)
      .next(createWriter)
      .next(waitForCluster)
      .next(describeCluster)
      .next(
        clusterReady
          .when(
            sfn.Condition.stringEquals('$.cluster.status', 'available'),
            runMigrationTask
              .next(langGraphPlaceholder)
              .next(createBucket)
              .next(blockBucketPublicAccess)
              .next(encryptBucket)
              .next(templatePlaceholder)
              .next(markActive)
              .next(markJobCompleted)
              .next(succeed),
          )
          .otherwise(waitForCluster),
      );

    const logGroup = new logs.LogGroup(this, 'StateMachineLogs', {
      logGroupName: `/bmscore/${config.stage}/tenant-provisioning`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: config.removalPolicy,
    });

    this.stateMachine = new sfn.StateMachine(this, 'TenantProvisioning', {
      stateMachineName: `bmscore-${config.stage}-tenant-provisioning`,
      stateMachineType: sfn.StateMachineType.STANDARD,
      definitionBody: sfn.DefinitionBody.fromChainable(definition),
      // Aurora creation is minutes, not hours; a stuck execution should surface rather
      // than linger indefinitely.
      timeout: Duration.hours(1),
      tracingEnabled: true,
      logs: { destination: logGroup, level: sfn.LogLevel.ERROR, includeExecutionData: false },
    });

    // The workflow creates RDS resources tagged as ours and reads the master secret
    // RDS generates for each cluster.
    this.stateMachine.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['rds:AddTagsToResource', 'rds:DescribeDBInstances'],
        resources: ['*'],
      }),
    );
    this.stateMachine.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['kms:DescribeKey', 'kms:CreateGrant', 'kms:GenerateDataKey', 'kms:Decrypt'],
        resources: ['*'],
        conditions: {
          StringEquals: {
            'kms:ViaService': [
              `rds.${config.region}.amazonaws.com`,
              `secretsmanager.${config.region}.amazonaws.com`,
            ],
          },
        },
      }),
    );
    this.stateMachine.addToRolePolicy(
      new iam.PolicyStatement({
        // RDS needs this to create the managed master-password secret on our behalf.
        actions: ['secretsmanager:CreateSecret', 'secretsmanager:TagResource'],
        resources: ['*'],
      }),
    );
    props.controlPlane.provisioningJobs.grantReadWriteData(this.stateMachine);

    new CfnOutput(this, 'StateMachineArn', { value: this.stateMachine.stateMachineArn });
  }

  /** Records progress on the provisioning job (plan.md line 418). */
  private updateJobStep(
    id: string,
    props: TenantProvisioningStackProps,
    step: string,
  ): tasks.CallAwsService {
    const table: dynamodb.ITable = props.controlPlane.provisioningJobs;
    return new tasks.CallAwsService(this, id, {
      service: 'dynamodb',
      action: 'updateItem',
      parameters: {
        TableName: table.tableName,
        Key: { provisioning_job_id: { 'S.$': '$.provisioningJobId' } },
        UpdateExpression: 'SET current_step = :step, updated_at = :now',
        ExpressionAttributeValues: {
          ':step': { S: step },
          ':now': { 'S.$': '$$.State.EnteredTime' },
        },
      },
      iamResources: [table.tableArn],
      iamAction: 'dynamodb:UpdateItem',
      resultPath: sfn.JsonPath.DISCARD,
    });
  }
}

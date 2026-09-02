/**
 * Network stack — one shared VPC for the whole platform (plan.md §52, line 2036).
 *
 * plan.md line 2038 is explicit that MVP does not create a VPC per customer. Tenant
 * isolation is enforced at the database and credential layer, not the network layer,
 * so a single well-segmented VPC is both sufficient and dramatically cheaper.
 *
 * ## Three subnet groups, and exactly one route to the internet
 *
 * For most of this platform's life there was no NAT Gateway at all, and the reasoning
 * was sound as far as it went: everything the tasks needed — ECR, S3, Secrets Manager,
 * CloudWatch Logs, DynamoDB, Step Functions, Cognito, Bedrock, EventBridge Scheduler —
 * has an interface or gateway endpoint, which is cheaper *and* more private than a NAT.
 * Phase 3 was expected to end that (plan.md §4 named OpenRouter, which has no VPC
 * endpoint) and did not: Bedrock's endpoint covers the whole model allowlist.
 *
 * §2.27 records what changed. Connectors and channels talk to Xero, Sage, Meta and
 * Slack — none of which is an AWS service, and none of which can be reached by adding
 * an endpoint. So there is now one NAT Gateway, and one subnet group routed to it.
 *
 * **A NAT grants egress to a subnet whose route table points at it, and to nothing
 * else.** §2.15 previously claimed a NAT would give *every* isolated task general
 * internet access as a side effect; that was a factual error about AWS routing, and it
 * is corrected in decisions.md rather than quietly dropped. The `private` group's route
 * table is untouched by `natGateways: 1` — CDK only wires NAT routes into
 * `PRIVATE_WITH_EGRESS` subnets — which is precisely why this shape is safe.
 *
 * The property that replaces "there is no NAT" is stronger and is asserted by
 * `infra/cdk/test/egress.test.ts`:
 *
 *   - no `PRIVATE_ISOLATED` subnet has a route to a NAT gateway or an internet gateway;
 *   - the one task that *does* have egress, `apps/egress`, carries
 *     `egressSecurityGroup`, which is absent from `tenantDbSecurityGroup`'s ingress
 *     rules and therefore cannot open a socket to any tenant database.
 *
 * No process holds both general internet access and a route to tenant data. That is
 * invariant 9, and it survives the NAT.
 */
import { Stack, type StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';
import type { Construct } from 'constructs';
import type { BmsCoreConfig } from './config.js';

export interface NetworkStackProps extends StackProps {
  config: BmsCoreConfig;
}

export class NetworkStack extends Stack {
  readonly vpc: ec2.Vpc;
  /** Aurora clusters and most ECS tasks live here; no route to the internet. */
  readonly isolatedSubnets: ec2.SubnetSelection;
  /**
   * The one subnet group with a route to the NAT gateway, and therefore the only place
   * a task can reach a third-party API. `apps/egress` is the only occupant, and
   * `egress.test.ts` asserts that it stays that way.
   */
  readonly egressSubnets: ec2.SubnetSelection;
  /**
   * The ECS cluster and the two security groups live here rather than in
   * SharedCompute because both SharedCompute and TenantProvisioning need them. Owning
   * them at the network layer keeps the stack dependency graph acyclic: everything
   * points at Network, and Network points at nothing.
   */
  readonly ecsCluster: ecs.Cluster;
  /** Applied to every application task: API, web, worker, ingress, provisioning task. */
  readonly appSecurityGroup: ec2.SecurityGroup;
  /**
   * Applied to `apps/egress` and to nothing else.
   *
   * This group exists to be *absent* from `tenantDbSecurityGroup`'s ingress rules. Giving
   * the egress service the obvious group would create one process holding both general
   * internet access and a route to every tenant database — the exfiltration path
   * invariant 9 exists to deny. See §2.28.
   */
  readonly egressSecurityGroup: ec2.SecurityGroup;
  /** Applied to every dynamically provisioned tenant Aurora cluster. */
  readonly tenantDbSecurityGroup: ec2.SecurityGroup;
  /**
   * The load balancer's own group. It lives here, not in SharedCompute, because
   * attaching a target makes CDK authorise ALB → task ingress on the app group. With
   * the two groups in different stacks that rule would point Network at SharedCompute
   * and close a dependency cycle; owning both here keeps the rule stack-local.
   */
  readonly albSecurityGroup: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props: NetworkStackProps) {
    super(scope, id, props);

    this.vpc = new ec2.Vpc(this, 'Vpc', {
      vpcName: `bmscore-${props.config.stage}`,
      ipAddresses: ec2.IpAddresses.cidr('10.20.0.0/16'),
      // Two AZs is the minimum Aurora and the ALB require; a third adds cost without
      // changing Phase 1's availability story.
      maxAzs: 2,
      // One, not one per AZ. The second AZ's egress therefore crosses an AZ boundary,
      // which at these volumes costs cents and halves the standing charge.
      natGateways: 1,
      // Appended, never reordered. CDK's `createSubnets` allocates group by group in
      // array order, so adding a group at the end leaves every existing subnet's CIDR
      // and logical id untouched — and a subnet replacement on a VPC holding live
      // tenant Aurora clusters would be unrecoverable. `cdk diff` before deploying.
      subnetConfiguration: [
        {
          name: 'public',
          subnetType: ec2.SubnetType.PUBLIC,
          cidrMask: 24,
        },
        {
          name: 'private',
          subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
          cidrMask: 22,
        },
        {
          // The NAT route lives here and only here. One /24 is 251 usable addresses,
          // which is far more than a single small service will ever want.
          name: 'egress',
          subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
          cidrMask: 24,
        },
      ],
      enableDnsHostnames: true,
      enableDnsSupport: true,
    });

    this.isolatedSubnets = { subnetType: ec2.SubnetType.PRIVATE_ISOLATED };
    this.egressSubnets = { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS };

    // Gateway endpoints are free and cover the two highest-volume services.
    this.vpc.addGatewayEndpoint('S3Endpoint', {
      service: ec2.GatewayVpcEndpointAwsService.S3,
      subnets: [this.isolatedSubnets],
    });
    this.vpc.addGatewayEndpoint('DynamoDbEndpoint', {
      service: ec2.GatewayVpcEndpointAwsService.DYNAMODB,
      subnets: [this.isolatedSubnets],
    });

    // Interface endpoints — these are what keep the *isolated* subnets working without
    // any internet route at all. ECR needs both the API and the Docker registry
    // endpoint to pull an image.
    //
    // Deliberately created in the isolated subnets only. The egress subnets reach these
    // same ENIs over the VPC-local route, and private DNS resolves there for them too,
    // so duplicating every endpoint into a third subnet group would add an ENI per
    // service per AZ and buy nothing.
    const interfaceEndpoints: Record<string, ec2.InterfaceVpcEndpointAwsService> = {
      EcrApi: ec2.InterfaceVpcEndpointAwsService.ECR,
      EcrDocker: ec2.InterfaceVpcEndpointAwsService.ECR_DOCKER,
      CloudWatchLogs: ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS,
      SecretsManager: ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER,
      StepFunctions: ec2.InterfaceVpcEndpointAwsService.STEP_FUNCTIONS,
      Rds: ec2.InterfaceVpcEndpointAwsService.RDS,
      Sqs: ec2.InterfaceVpcEndpointAwsService.SQS,
      // Required, not optional. With no NAT gateway these subnets have no route to
      // the public internet, and both tiers must reach Cognito: the API fetches the
      // JWKS to verify every token, and the web tier calls SignUp/InitiateAuth
      // server-side on the browser's behalf. Omitting this makes the API container
      // fail at startup, which surfaces as an ECS circuit-breaker rollback rather
      // than anything mentioning Cognito.
      CognitoIdp: ec2.InterfaceVpcEndpointAwsService.COGNITO_IDP,
      // Phase 3's AI provider. This one endpoint covers the entire model allowlist:
      // every model is invoked through a `global.*` inference profile, which is
      // addressed at the *regional* bedrock-runtime endpoint — AWS does the
      // cross-region routing on its own side of the connection, so no client-side
      // egress is involved. Verified present in all three af-south-1 AZs.
      BedrockRuntime: ec2.InterfaceVpcEndpointAwsService.BEDROCK_RUNTIME,
      // Phase 4's scheduled workflow triggers (§32). The API calls CreateSchedule when
      // a schedule trigger is published, and with no NAT gateway that call has no route
      // out without this endpoint.
      //
      // Constructed by name rather than taken from the static list: aws-cdk-lib 2.266.0
      // has no `InterfaceVpcEndpointAwsService.SCHEDULER` constant, even though AWS
      // documents `com.amazonaws.<region>.scheduler` as a supported PrivateLink service.
      // The absence is in the CDK, not in the service — the same shape of gap Appendix
      // C2 records for Bedrock's region table. Replace this with the constant when a
      // later CDK adds one.
      Scheduler: new ec2.InterfaceVpcEndpointAwsService('scheduler'),
    };

    for (const [id_, service] of Object.entries(interfaceEndpoints)) {
      this.vpc.addInterfaceEndpoint(`${id_}Endpoint`, {
        service,
        subnets: this.isolatedSubnets,
        privateDnsEnabled: true,
      });
    }

    this.appSecurityGroup = new ec2.SecurityGroup(this, 'AppSecurityGroup', {
      vpc: this.vpc,
      securityGroupName: `bmscore-${props.config.stage}-app`,
      description: 'bmscore application tasks (api, worker, provisioning)',
      allowAllOutbound: true,
    });

    this.albSecurityGroup = new ec2.SecurityGroup(this, 'AlbSecurityGroup', {
      vpc: this.vpc,
      securityGroupName: `bmscore-${props.config.stage}-alb`,
      description: 'bmscore public application load balancer',
      allowAllOutbound: true,
    });

    this.albSecurityGroup.addIngressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(80),
      'HTTP from the internet (CloudFront origin fetches)',
    );

    // Application containers listen on 3000; only the load balancer may reach them.
    this.appSecurityGroup.addIngressRule(
      this.albSecurityGroup,
      ec2.Port.tcp(3000),
      'Application traffic from the load balancer',
    );

    // The web tier calls the API server-side, so one application task must be able to
    // reach another. It cannot go via the ALB: that is internet-facing and these
    // subnets have no route to the internet, so the traffic stays inside the VPC and
    // is resolved through Cloud Map instead.
    this.appSecurityGroup.addIngressRule(
      this.appSecurityGroup,
      ec2.Port.tcp(3000),
      'Service-to-service traffic between bmscore application tasks',
    );

    // The egress tier. Separate from `appSecurityGroup` on purpose, and the separation
    // is the whole security argument for this design — see the header and §2.28.
    this.egressSecurityGroup = new ec2.SecurityGroup(this, 'EgressSecurityGroup', {
      vpc: this.vpc,
      securityGroupName: `bmscore-${props.config.stage}-egress`,
      description: 'bmscore egress service - internet access, no tenant database reach',
      allowAllOutbound: true,
    });

    // Inbound to egress, which grants egress nothing: api and worker call it over Cloud
    // Map, exactly as web calls api. The `appSecurityGroup` self-rule above does *not*
    // cover this — that rule's source and destination are both the app group — so
    // without this rule the egress service is unreachable.
    this.egressSecurityGroup.addIngressRule(
      this.appSecurityGroup,
      ec2.Port.tcp(3000),
      'Connector and channel calls from bmscore application tasks',
    );

    this.tenantDbSecurityGroup = new ec2.SecurityGroup(this, 'TenantDbSecurityGroup', {
      vpc: this.vpc,
      securityGroupName: `bmscore-${props.config.stage}-tenant-db`,
      description: 'bmscore tenant Aurora clusters',
      allowAllOutbound: false,
    });

    // The only path to any tenant database is from an application task. Combined with
    // isolated subnets and no public accessibility, this satisfies "Databases remain
    // private" (plan.md line 2097).
    //
    // `egressSecurityGroup` is deliberately not listed, and adding it would be the
    // single most damaging one-line change anyone could make to this file. Egress has a
    // route to the internet; giving it a route to tenant data as well is the whole
    // exfiltration path invariant 9 denies. `egress.test.ts` asserts this list is
    // exactly `[appSecurityGroup]`.
    this.tenantDbSecurityGroup.addIngressRule(
      this.appSecurityGroup,
      ec2.Port.tcp(5432),
      'PostgreSQL from bmscore application tasks only',
    );

    this.ecsCluster = new ecs.Cluster(this, 'Cluster', {
      clusterName: `bmscore-${props.config.stage}`,
      vpc: this.vpc,
      containerInsightsV2: props.config.isEphemeral
        ? ecs.ContainerInsights.DISABLED
        : ecs.ContainerInsights.ENABLED,
    });

    // Private DNS for service-to-service calls. The web tier resolves the API at
    // `api.bmscore-<stage>.local` rather than through the public load balancer.
    this.ecsCluster.addDefaultCloudMapNamespace({
      name: `bmscore-${props.config.stage}.local`,
      type: servicediscovery.NamespaceType.DNS_PRIVATE,
      vpc: this.vpc,
    });
  }
}

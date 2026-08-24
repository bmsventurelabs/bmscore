/**
 * Network stack — one shared VPC for the whole platform (plan.md §52, line 2036).
 *
 * plan.md line 2038 is explicit that MVP does not create a VPC per customer. Tenant
 * isolation is enforced at the database and credential layer, not the network layer,
 * so a single well-segmented VPC is both sufficient and dramatically cheaper.
 *
 * Cost note: this stack deliberately provisions **no NAT Gateway**. A NAT Gateway bills
 * hourly whether or not traffic flows. Everything the tasks need — ECR, S3, Secrets
 * Manager, CloudWatch Logs, DynamoDB, Step Functions, Cognito, Bedrock — is reached
 * through VPC endpoints instead, which are also the more private path.
 *
 * Phase 3 was expected to end this: plan.md §4 named OpenRouter, which is on the public
 * internet and has no VPC endpoint, and A3.1 of the Phase 1 appendix budgeted for a NAT
 * Gateway here. Moving the AI provider to Amazon Bedrock removed the requirement
 * entirely — `bedrock-runtime` has an interface endpoint in af-south-1, and every model
 * in the allowlist is reachable through it via a `global.*` inference profile. The
 * zero-egress property is preserved: **nothing in the isolated subnets can reach the
 * public internet, and nothing needs to.**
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
  /** Aurora clusters and ECS tasks live here; no route to the internet. */
  readonly isolatedSubnets: ec2.SubnetSelection;
  /**
   * The ECS cluster and the two security groups live here rather than in
   * SharedCompute because both SharedCompute and TenantProvisioning need them. Owning
   * them at the network layer keeps the stack dependency graph acyclic: everything
   * points at Network, and Network points at nothing.
   */
  readonly ecsCluster: ecs.Cluster;
  /** Applied to every application task: API, worker, provisioning task. */
  readonly appSecurityGroup: ec2.SecurityGroup;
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
      natGateways: 0,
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
      ],
      enableDnsHostnames: true,
      enableDnsSupport: true,
    });

    this.isolatedSubnets = { subnetType: ec2.SubnetType.PRIVATE_ISOLATED };

    // Gateway endpoints are free and cover the two highest-volume services.
    this.vpc.addGatewayEndpoint('S3Endpoint', {
      service: ec2.GatewayVpcEndpointAwsService.S3,
      subnets: [this.isolatedSubnets],
    });
    this.vpc.addGatewayEndpoint('DynamoDbEndpoint', {
      service: ec2.GatewayVpcEndpointAwsService.DYNAMODB,
      subnets: [this.isolatedSubnets],
    });

    // Interface endpoints — these are what make a NAT Gateway unnecessary. ECR needs
    // both the API and the Docker registry endpoint to pull an image.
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

    this.tenantDbSecurityGroup = new ec2.SecurityGroup(this, 'TenantDbSecurityGroup', {
      vpc: this.vpc,
      securityGroupName: `bmscore-${props.config.stage}-tenant-db`,
      description: 'bmscore tenant Aurora clusters',
      allowAllOutbound: false,
    });

    // The only path to any tenant database is from an application task. Combined with
    // isolated subnets and no public accessibility, this satisfies "Databases remain
    // private" (plan.md line 2097).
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

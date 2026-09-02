/**
 * The stack graph, assembled in one place.
 *
 * Dependencies flow one way:
 *
 *   Network ──┬─> TenantProvisioning ──> SharedCompute
 *   ControlPlane ──┴─> Notifications ──> Auth ──┘
 *   Messaging ─────────┘
 *
 * Notifications is the one stack plan.md §52 does not name: it arrived with email, and
 * it holds the only functions in the platform with internet egress. It sits between
 * ControlPlane/Messaging and Auth because the user pool references both its
 * custom-sender function and its KMS key.
 *
 * The ECS cluster and security groups live in Network precisely so this graph has no
 * cycle: TenantProvisioning needs compute primitives to run its one-shot task, and
 * SharedCompute needs the state machine ARN to hand to the API.
 *
 * ## Why this is a function and not `bin/bmscore.ts`
 *
 * `infra/cdk/test/egress.test.ts` asserts platform-wide properties — that no isolated
 * subnet has an internet route, that exactly one service sits in the egress subnets,
 * that no Lambda has a `VpcConfig`. Those are only worth asserting against the *real*
 * graph. A test that rebuilt an approximation of this wiring would drift from it, and
 * would then keep passing while the thing it claimed to check had changed.
 *
 * So the entry point and the test call the same function. The only thing that differs
 * is the image factory: the entry point stages real Docker assets, the test passes
 * registry stubs, because copying the repository tree five times proves nothing about
 * routing and takes minutes.
 */
import { type App, Tags } from 'aws-cdk-lib';
import type * as ecs from 'aws-cdk-lib/aws-ecs';
import { resolveConfig, stackName } from './config.js';
import { NetworkStack } from './network-stack.js';
import { ControlPlaneStack } from './control-plane-stack.js';
import { AuthStack } from './auth-stack.js';
import { MessagingStack } from './messaging-stack.js';
import { NotificationsStack } from './notifications-stack.js';
import { TenantProvisioningStack } from './tenant-provisioning-stack.js';
import { SharedComputeStack } from './shared-compute-stack.js';
import { ObservabilityStack } from './observability-stack.js';

/**
 * How container images are obtained.
 *
 * `NotificationsStack` takes a raw directory and exclude list rather than a built asset,
 * because a `DockerImageAsset` must be scoped to the Stack that owns it.
 */
export interface ImageFactory {
  image(app_: string): ecs.ContainerImage;
  imageContext: { directory: string; exclude: string[] };
}

export interface BmsCoreStacks {
  network: NetworkStack;
  controlPlane: ControlPlaneStack;
  messaging: MessagingStack;
  notifications: NotificationsStack;
  auth: AuthStack;
  tenantProvisioning: TenantProvisioningStack;
  sharedCompute: SharedComputeStack;
  observability: ObservabilityStack;
}

export function buildStacks(app: App, images: ImageFactory): BmsCoreStacks {
  const config = resolveConfig(app);
  const env = { account: config.account, region: config.region };

  const network = new NetworkStack(app, stackName(config.stage, 'network'), { env, config });

  const controlPlane = new ControlPlaneStack(app, stackName(config.stage, 'control-plane'), {
    env,
    config,
  });

  const messaging = new MessagingStack(app, stackName(config.stage, 'messaging'), { env, config });

  // The platform's egress boundary: three Lambda functions with no VPC attachment, and
  // the KMS key Cognito encrypts its one-time codes with. Declared before Auth because
  // Auth's user pool references both the custom-sender function and that key.
  const notifications = new NotificationsStack(app, stackName(config.stage, 'notifications'), {
    env,
    config,
    controlPlane,
    messaging,
    imageContext: images.imageContext,
  });

  const auth = new AuthStack(app, stackName(config.stage, 'auth'), {
    env,
    config,
    controlPlane,
    messaging,
    notifications,
  });

  const tenantProvisioning = new TenantProvisioningStack(
    app,
    stackName(config.stage, 'tenant-provisioning'),
    {
      env,
      config,
      vpc: network.vpc,
      cluster: network.ecsCluster,
      appSecurityGroup: network.appSecurityGroup,
      tenantDbSecurityGroup: network.tenantDbSecurityGroup,
      controlPlane,
      provisioningTaskImage: images.image('provisioning-task'),
    },
  );

  const sharedCompute = new SharedComputeStack(app, stackName(config.stage, 'shared-compute'), {
    env,
    config,
    vpc: network.vpc,
    cluster: network.ecsCluster,
    appSecurityGroup: network.appSecurityGroup,
    albSecurityGroup: network.albSecurityGroup,
    egressSecurityGroup: network.egressSecurityGroup,
    egressSubnets: network.egressSubnets,
    controlPlane,
    auth,
    messaging,
    provisioningStateMachine: tenantProvisioning.stateMachine,
    templateInstallStateMachine: tenantProvisioning.templateInstallStateMachine,
    apiImage: images.image('api'),
    webImage: images.image('web'),
    workerImage: images.image('worker'),
    egressImage: images.image('egress'),
    ingressImage: images.image('ingress'),
  });

  const observability = new ObservabilityStack(app, stackName(config.stage, 'observability'), {
    env,
    config,
    sharedCompute,
    messaging,
    controlPlane,
    tenantProvisioning,
  });

  // Explicit, so `cdk deploy --all` orders correctly even where CDK cannot infer it
  // from a token reference.
  notifications.addStackDependency(controlPlane);
  notifications.addStackDependency(messaging);
  auth.addStackDependency(controlPlane);
  auth.addStackDependency(notifications);
  tenantProvisioning.addStackDependency(network);
  tenantProvisioning.addStackDependency(controlPlane);
  sharedCompute.addStackDependency(tenantProvisioning);
  sharedCompute.addStackDependency(auth);
  sharedCompute.addStackDependency(messaging);
  observability.addStackDependency(sharedCompute);

  Tags.of(app).add('bmscore:stage', config.stage);
  Tags.of(app).add('bmscore:managed-by', 'cdk');

  return {
    network,
    controlPlane,
    messaging,
    notifications,
    auth,
    tenantProvisioning,
    sharedCompute,
    observability,
  };
}

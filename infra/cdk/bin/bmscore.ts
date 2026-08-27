#!/usr/bin/env tsx
/**
 * CDK app entry point.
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
 */
import 'source-map-support/register.js';
import { App, Tags } from 'aws-cdk-lib';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import { Platform } from 'aws-cdk-lib/aws-ecr-assets';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveConfig, stackName } from '../lib/config.js';
import { NetworkStack } from '../lib/network-stack.js';
import { ControlPlaneStack } from '../lib/control-plane-stack.js';
import { AuthStack } from '../lib/auth-stack.js';
import { MessagingStack } from '../lib/messaging-stack.js';
import { NotificationsStack } from '../lib/notifications-stack.js';
import { TenantProvisioningStack } from '../lib/tenant-provisioning-stack.js';
import { SharedComputeStack } from '../lib/shared-compute-stack.js';
import { ObservabilityStack } from '../lib/observability-stack.js';

const app = new App();
const config = resolveConfig(app);
const env = { account: config.account, region: config.region };

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/**
 * Images are built from the monorepo root so each Dockerfile can see the workspace
 * lockfile and the shared packages. CDK builds and pushes them to its own ECR
 * repository during `cdk deploy` — no separate image pipeline to run first.
 */
/**
 * Everything excluded from an image build context, shared by both helpers below.
 *
 * `cdk.out` MUST be excluded: CDK stages an asset by copying this directory tree, and
 * `cdk.out` lives inside it — without this the copy recurses into the asset it is
 * currently writing and dies with ENAMETOOLONG.
 */
const IMAGE_EXCLUDE = [
  '**/node_modules',
  '**/dist',
  '**/build',
  // Next.js build output. Excluded for the same reason as node_modules: the image
  // rebuilds it anyway, and .next/standalone contains a second full copy of the
  // traced dependency tree.
  '**/.next',
  '**/*.tsbuildinfo',
  'infra/cdk/cdk.out',
  '.git',
  '.bmscore',
  'coverage',
];

const image = (app_: string) =>
  ecs.ContainerImage.fromAsset(repoRoot, {
    file: path.join('apps', app_, 'Dockerfile'),
    // Pinned rather than inherited from the build host, so the image architecture
    // always matches the ARM64 runtimePlatform declared on the task definitions.
    platform: Platform.LINUX_ARM64,
    exclude: IMAGE_EXCLUDE,
  });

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
  imageContext: { directory: repoRoot, exclude: IMAGE_EXCLUDE },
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
    provisioningTaskImage: image('provisioning-task'),
  },
);

const sharedCompute = new SharedComputeStack(app, stackName(config.stage, 'shared-compute'), {
  env,
  config,
  vpc: network.vpc,
  cluster: network.ecsCluster,
  appSecurityGroup: network.appSecurityGroup,
  albSecurityGroup: network.albSecurityGroup,
  controlPlane,
  auth,
  messaging,
  provisioningStateMachine: tenantProvisioning.stateMachine,
  templateInstallStateMachine: tenantProvisioning.templateInstallStateMachine,
  apiImage: image('api'),
  webImage: image('web'),
  workerImage: image('worker'),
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

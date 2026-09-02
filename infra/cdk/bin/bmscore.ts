#!/usr/bin/env tsx
/**
 * CDK app entry point.
 *
 * The stack graph itself lives in `lib/app.ts`, so that `test/egress.test.ts` can
 * synthesise the *real* wiring rather than a copy of it that would drift. All this file
 * owns is how images are built — which is the one thing a test must not do.
 */
import 'source-map-support/register.js';
import { App } from 'aws-cdk-lib';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import { Platform } from 'aws-cdk-lib/aws-ecr-assets';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildStacks } from '../lib/app.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/**
 * Everything excluded from an image build context.
 *
 * Images are built from the monorepo root so each Dockerfile can see the workspace
 * lockfile and the shared packages. CDK builds and pushes them to its own ECR repository
 * during `cdk deploy` — no separate image pipeline to run first.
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

buildStacks(new App(), {
  image,
  imageContext: { directory: repoRoot, exclude: IMAGE_EXCLUDE },
});

/**
 * The egress audit.
 *
 * ## Why this file exists, and why it did not before
 *
 * `docs/roadmap.md` recorded this audit as **done**, twice, struck through — once under
 * Stage 2 ("the synthesised templates still show `natGateways: 0` … and no `VpcConfig`
 * on any Lambda") and once in the verification list. Neither was true. There was no
 * `infra/cdk/test/` directory, no `test` script in `infra/cdk/package.json`, no import of
 * `aws-cdk-lib/assertions` anywhere in the repository, and — the part that made it
 * invisible — the root `vitest.config.ts` globbed only `packages/*` and `apps/*`, so a
 * test placed here **could not have been collected even if it had existed**. A check that
 * cannot run passes by not existing.
 *
 * Stage 14 is what makes it matter. The platform now has a NAT gateway, so "there is no
 * NAT" is no longer the thing to assert. What replaces it is stronger and is the whole
 * security argument of §2.27/§2.28:
 *
 *   **No process holds both a route to the internet and a route to tenant data.**
 *
 * That is not one property but four, and all four are checked below. Each is one line of
 * CDK away from being false, and none of them fails visibly at deploy time — a service
 * accidentally placed on `appSecurityGroup` in an egress subnet works perfectly.
 *
 * ## Against the real graph
 *
 * `buildStacks` is the same function `bin/bmscore.ts` calls. Only the image factory
 * differs: registry stubs here, because staging five copies of the repository tree proves
 * nothing about routing and takes minutes.
 */
import { describe, expect, it, beforeAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import { buildStacks, type BmsCoreStacks } from '../lib/app.js';

/** Every service, and where each is permitted to run. The allowlist is the assertion. */
const EXPECTED_PLACEMENT = {
  'bmscore-test-api': { subnets: 'isolated', securityGroup: 'app' },
  'bmscore-test-web': { subnets: 'isolated', securityGroup: 'app' },
  'bmscore-test-worker': { subnets: 'isolated', securityGroup: 'app' },
  'bmscore-test-egress': { subnets: 'egress', securityGroup: 'egress' },
  // Receiving needs no route out, so the most publicly exposed service in the platform
  // sits in the isolated subnets with the rest. Moving it into the egress subnets to
  // "simplify" would give the public front door both internet access and — through
  // `appSecurityGroup` — a route to every tenant database.
  'bmscore-test-ingress': { subnets: 'isolated', securityGroup: 'app' },
} as const;

let stacks: BmsCoreStacks;
let network: Template;
let sharedCompute: Template;
let notifications: Template;

/** Logical ids of every subnet in a group, taken from the synthesised template. */
function subnetIds(template: Template, group: 'public' | 'private' | 'egress'): string[] {
  const subnets = template.findResources('AWS::EC2::Subnet');
  return Object.keys(subnets).filter((id) => id.includes(`Vpc${group}Subnet`));
}

/**
 * A build context holding one empty Dockerfile.
 *
 * `NotificationsStack` constructs its `DockerImageAsset` itself — the construct must be
 * scoped to a Stack — so it cannot be stubbed the way the ECS images are, and CDK stages
 * an asset by *copying the directory tree* at synth time. Pointed at the repository root
 * that is a multi-minute copy per run; pointed at anything containing `node_modules` it
 * effectively never finishes. A two-file fixture stages instantly and changes nothing
 * this file asserts, because none of it is about image contents.
 */
function stubImageContext(): { directory: string; exclude: string[] } {
  const directory = mkdtempSync(path.join(tmpdir(), 'bmscore-cdk-test-'));
  mkdirSync(path.join(directory, 'apps', 'email-sender'), { recursive: true });
  writeFileSync(path.join(directory, 'apps', 'email-sender', 'Dockerfile'), 'FROM scratch\n');
  return { directory, exclude: [] };
}

beforeAll(() => {
  const app = new App({
    context: { stage: 'test', account: '111111111111', region: 'af-south-1' },
  });
  stacks = buildStacks(app, {
    image: () => ecs.ContainerImage.fromRegistry('stub'),
    imageContext: stubImageContext(),
  });
  network = Template.fromStack(stacks.network);
  sharedCompute = Template.fromStack(stacks.sharedCompute);
  notifications = Template.fromStack(stacks.notifications);
});

describe('the NAT gateway', () => {
  it('is exactly one', () => {
    // One, not one per AZ. Two would double a standing charge to remove a cross-AZ data
    // fee measured in cents; zero would mean connectors cannot reach anything.
    network.resourceCountIs('AWS::EC2::NatGateway', 1);
  });

  it('is reachable only from the egress subnets', () => {
    const routes = network.findResources('AWS::EC2::Route');
    const natRouteTables = Object.values(routes)
      .filter((route) => 'NatGatewayId' in (route.Properties as Record<string, unknown>))
      .map((route) => (route.Properties as { RouteTableId: { Ref: string } }).RouteTableId.Ref);

    expect(natRouteTables.length).toBeGreaterThan(0);
    for (const table of natRouteTables) {
      expect(table).toMatch(/VpcegressSubnet\d+RouteTable/);
    }
  });
});

describe('the isolated subnets', () => {
  /**
   * The invariant that replaces "there is no NAT gateway" (§1.9).
   *
   * A NAT grants egress to a subnet whose route table points at it and to nothing else,
   * which is the fact §2.15 previously got wrong. This asserts the consequence directly
   * rather than asserting the absence of the mechanism: the `private` group's route
   * tables must carry **no route at all** — not to a NAT, not to an internet gateway.
   */
  it('have no route to a NAT gateway or an internet gateway', () => {
    const associations = network.findResources('AWS::EC2::SubnetRouteTableAssociation');
    const isolated = new Set(subnetIds(network, 'private'));

    const isolatedRouteTables = new Set(
      Object.values(associations)
        .filter((assoc) => {
          const props = assoc.Properties as { SubnetId: { Ref?: string } };
          return props.SubnetId.Ref !== undefined && isolated.has(props.SubnetId.Ref);
        })
        .map((assoc) => (assoc.Properties as { RouteTableId: { Ref: string } }).RouteTableId.Ref),
    );

    expect(isolated.size).toBe(2);
    expect(isolatedRouteTables.size).toBe(2);

    const offending = Object.entries(network.findResources('AWS::EC2::Route')).filter(
      ([, route]) => {
        const props = route.Properties as { RouteTableId: { Ref?: string } };
        return (
          props.RouteTableId.Ref !== undefined && isolatedRouteTables.has(props.RouteTableId.Ref)
        );
      },
    );

    expect(offending.map(([id]) => id)).toEqual([]);
  });

  it('still hold every VPC interface endpoint', () => {
    // The endpoints are what let the isolated subnets work with no internet route at
    // all. The egress subnets reach the same ENIs over the VPC-local route, so nothing
    // needed duplicating — but if these ever moved, the isolated tier would break in a
    // way that looks like a NAT problem.
    const endpoints = network.findResources('AWS::EC2::VPCEndpoint');
    const interfaces = Object.values(endpoints).filter(
      (endpoint) =>
        (endpoint.Properties as { VpcEndpointType?: string }).VpcEndpointType === 'Interface',
    );
    expect(interfaces.length).toBeGreaterThanOrEqual(10);

    const isolated = new Set(subnetIds(network, 'private'));
    for (const endpoint of interfaces) {
      const props = endpoint.Properties as { SubnetIds?: { Ref?: string }[] };
      for (const subnet of props.SubnetIds ?? []) {
        expect(subnet.Ref !== undefined && isolated.has(subnet.Ref)).toBe(true);
      }
    }
  });
});

describe('service placement', () => {
  /**
   * Resolves each ECS service to the subnet group and security group it actually runs in.
   *
   * Cross-stack, these render as `Fn::ImportValue` on an export name that embeds the
   * producing stack's *logical id* — `...RefVpcprivateSubnet1SubnetCEAD3716...`. So the
   * resolution is done by looking those logical ids up in the network template and
   * matching them, rather than by pattern-matching a name: a renamed subnet group would
   * then fail loudly here instead of quietly reporting 'unknown' for everything.
   */
  function placements(): Record<string, { subnets: string; securityGroups: string[] }> {
    const services = sharedCompute.findResources('AWS::ECS::Service');
    const isolated = subnetIds(network, 'private');
    const egress = subnetIds(network, 'egress');
    expect(isolated.length, 'isolated subnets found in network template').toBe(2);
    expect(egress.length, 'egress subnets found in network template').toBe(2);

    const groups = network.findResources('AWS::EC2::SecurityGroup');
    const groupId = (description: string): string => {
      const found = Object.entries(groups).find(
        ([, group]) =>
          (group.Properties as { GroupDescription?: string }).GroupDescription === description,
      );
      expect(found, `security group: ${description}`).toBeDefined();
      return (found as [string, unknown])[0];
    };
    const appGroupId = groupId('bmscore application tasks (api, worker, provisioning)');
    const egressGroupId = groupId(
      'bmscore egress service - internet access, no tenant database reach',
    );

    const result: Record<string, { subnets: string; securityGroups: string[] }> = {};

    for (const service of Object.values(services)) {
      const props = service.Properties as {
        ServiceName: string;
        NetworkConfiguration?: {
          AwsvpcConfiguration?: { Subnets?: unknown[]; SecurityGroups?: unknown[] };
        };
      };
      const config = props.NetworkConfiguration?.AwsvpcConfiguration;
      const renderedSubnets = JSON.stringify(config?.Subnets ?? []);
      const renderedGroups = JSON.stringify(config?.SecurityGroups ?? []);

      const inEgress = egress.every((id) => renderedSubnets.includes(id));
      const inIsolated = isolated.every((id) => renderedSubnets.includes(id));

      const securityGroups: string[] = [];
      if (renderedGroups.includes(appGroupId)) securityGroups.push('app');
      if (renderedGroups.includes(egressGroupId)) securityGroups.push('egress');

      result[props.ServiceName] = {
        subnets: inEgress ? 'egress' : inIsolated ? 'isolated' : 'unknown',
        securityGroups,
      };
    }
    return result;
  }

  it('matches the allowlist exactly', () => {
    const actual = placements();
    expect(Object.keys(actual).sort()).toEqual(Object.keys(EXPECTED_PLACEMENT).sort());

    for (const [name, expected] of Object.entries(EXPECTED_PLACEMENT)) {
      expect(actual[name]?.subnets, `${name} subnets`).toBe(expected.subnets);
      expect(actual[name]?.securityGroups, `${name} security group`).toEqual([
        expected.securityGroup,
      ]);
    }
  });

  /**
   * The one that matters most, stated on its own so a failure names the real problem.
   *
   * `appSecurityGroup` may reach every tenant Aurora cluster on 5432. A service holding
   * it *and* sitting in a subnet with a NAT route is one process with both internet
   * access and a route to every tenant's data — which is the exfiltration path this
   * whole design exists to prevent, and it would deploy and run perfectly.
   */
  it('never puts a service with appSecurityGroup in an egress subnet', () => {
    const offenders = Object.entries(placements()).filter(
      ([, placement]) => placement.subnets === 'egress' && placement.securityGroups.includes('app'),
    );
    expect(offenders.map(([name]) => name)).toEqual([]);
  });

  it('puts only the egress service in the egress subnets', () => {
    const inEgress = Object.entries(placements())
      .filter(([, placement]) => placement.subnets === 'egress')
      .map(([name]) => name);
    expect(inEgress).toEqual(['bmscore-test-egress']);
  });
});

describe('tenant database reachability', () => {
  /**
   * The other half of the same property.
   *
   * Service placement says egress is not on the app group. This says the app group is
   * the *only* thing the tenant database group admits — so even if a future service were
   * given both, adding `egressSecurityGroup` here would be a second deliberate act
   * rather than an oversight.
   */
  it('admits exactly appSecurityGroup and nothing else', () => {
    const tenantDb = Object.entries(network.findResources('AWS::EC2::SecurityGroup')).find(
      ([, group]) =>
        (group.Properties as { GroupDescription?: string }).GroupDescription ===
        'bmscore tenant Aurora clusters',
    );
    expect(tenantDb).toBeDefined();
    const [tenantDbId] = tenantDb as [string, unknown];

    const appGroup = Object.entries(network.findResources('AWS::EC2::SecurityGroup')).find(
      ([, group]) =>
        (group.Properties as { GroupDescription?: string }).GroupDescription ===
        'bmscore application tasks (api, worker, provisioning)',
    );
    expect(appGroup).toBeDefined();
    const [appGroupId] = appGroup as [string, unknown];

    // Ingress into the tenant group is authored both inline and as separate resources
    // depending on how CDK renders it; both are collected.
    const inline = (
      (network.findResources('AWS::EC2::SecurityGroup')[tenantDbId]?.Properties ?? {}) as {
        SecurityGroupIngress?: unknown[];
      }
    ).SecurityGroupIngress;

    const separate = Object.values(network.findResources('AWS::EC2::SecurityGroupIngress')).filter(
      (rule) =>
        JSON.stringify((rule.Properties as { GroupId?: unknown }).GroupId ?? '').includes(
          tenantDbId,
        ),
    );

    const sources = [...(inline ?? []), ...separate.map((rule) => rule.Properties)].map((rule) =>
      JSON.stringify(rule),
    );

    expect(sources.length).toBeGreaterThan(0);
    for (const source of sources) {
      expect(source, 'tenant db ingress source').toContain(appGroupId);
      // The single most damaging one-line change anyone could make to network-stack.ts.
      expect(source, 'egress must never reach a tenant database').not.toContain(
        'EgressSecurityGroup',
      );
    }
  });
});

describe('the Lambda egress boundary', () => {
  /**
   * §2.15's other half, and still true after the NAT.
   *
   * Email leaves through functions with **no VPC attachment at all**, which is why
   * invariant 9 held before Stage 14 and still holds: those functions have no route
   * *into* the VPC either. A `VpcConfig` appearing here would not break anything
   * visibly — it would quietly put a function that talks to Resend inside the network
   * holding tenant databases.
   */
  it('leaves every Lambda outside the VPC', () => {
    for (const stack of [
      notifications,
      sharedCompute,
      network,
      Template.fromStack(stacks.auth),
      Template.fromStack(stacks.tenantProvisioning),
    ]) {
      for (const [id, fn] of Object.entries(stack.findResources('AWS::Lambda::Function'))) {
        expect(
          (fn.Properties as { VpcConfig?: unknown }).VpcConfig,
          `${id} VpcConfig`,
        ).toBeUndefined();
      }
    }
  });

  it('exposes exactly one Function URL, the email webhook', () => {
    // Public by necessity — Resend cannot SigV4-sign — and guarded by a Svix signature
    // check that refuses outright when no signing secret is configured. A second one
    // appearing here is a new public entry point to the platform.
    notifications.resourceCountIs('AWS::Lambda::Url', 1);
    for (const stack of [sharedCompute, network, Template.fromStack(stacks.auth)]) {
      stack.resourceCountIs('AWS::Lambda::Url', 0);
    }
  });
});

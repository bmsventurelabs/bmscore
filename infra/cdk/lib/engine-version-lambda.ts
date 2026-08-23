/**
 * Inline Lambda source for Aurora engine-version discovery.
 *
 * plan.md §10 (lines 431-441) forbids hard-coding an Aurora PostgreSQL version and
 * requires the provisioner to ask AWS which versions actually support
 * `aurora-postgresql` + `db.serverless` in the target region at provisioning time.
 *
 * `DescribeOrderableDBInstanceOptions` filtered by `DBInstanceClass=db.serverless` is
 * the right call: it answers "what can I actually order here, right now", which is
 * strictly what we need, rather than "what versions exist" globally.
 *
 * Kept as inline source (no bundler) so the infrastructure has no build step of its
 * own. The AWS SDK v3 is present in the managed Node.js runtime.
 */
export const ENGINE_VERSION_LAMBDA_SOURCE = /* js */ `
const { RDSClient, DescribeOrderableDBInstanceOptionsCommand } = require('@aws-sdk/client-rds');

const CAPACITY_POLICIES = JSON.parse(process.env.CAPACITY_POLICIES);
const DEFAULT_POLICY = process.env.DEFAULT_CAPACITY_POLICY;

/** Numeric-aware comparison so 16.10 sorts above 16.9. */
function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

exports.handler = async (event) => {
  const region = process.env.AWS_REGION;
  const client = new RDSClient({ region });

  const versions = new Set();
  let marker;
  do {
    const page = await client.send(
      new DescribeOrderableDBInstanceOptionsCommand({
        Engine: 'aurora-postgresql',
        DBInstanceClass: 'db.serverless',
        Marker: marker,
      }),
    );
    for (const option of page.OrderableDBInstanceOptions ?? []) {
      if (option.EngineVersion) versions.add(option.EngineVersion);
    }
    marker = page.Marker;
  } while (marker);

  if (versions.size === 0) {
    throw new Error(
      'No aurora-postgresql engine version in ' + region + ' supports db.serverless'
    );
  }

  // An explicit pin wins, but only if AWS still offers it — otherwise fail loudly
  // rather than silently drifting to a different version than was intended.
  const pinned = process.env.AURORA_ENGINE_VERSION;
  let engineVersion;
  if (pinned) {
    if (!versions.has(pinned)) {
      throw new Error(
        'Pinned AURORA_ENGINE_VERSION ' + pinned + ' is not orderable with db.serverless in ' +
        region + '. Available: ' + [...versions].sort(compareVersions).join(', ')
      );
    }
    engineVersion = pinned;
  } else {
    engineVersion = [...versions].sort(compareVersions).pop();
  }

  const policyName = event.capacityPolicy && CAPACITY_POLICIES[event.capacityPolicy]
    ? event.capacityPolicy
    : DEFAULT_POLICY;
  const capacity = CAPACITY_POLICIES[policyName];

  return {
    engineVersion,
    capacityPolicy: policyName,
    minCapacity: capacity.minCapacity,
    maxCapacity: capacity.maxCapacity,
    availableVersions: [...versions].sort(compareVersions),
  };
};
`;

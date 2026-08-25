/**
 * What AWS saw while a k6 run was happening (plan.md Phase 6 load-test list).
 *
 * k6 measures the client's view: requests, latency, errors. Half of plan.md's list is
 * not visible from there at all — DB connection count, Aurora capacity utilisation, SQS
 * backlog. Those are *observed*, not driven, and they are the half that sizing actually
 * depends on: request latency says a run was slow, ACU says whether the database was the
 * reason.
 *
 *   pnpm loadtest:metrics --minutes 20
 *   pnpm loadtest:metrics --start 2026-08-25T01:00:00Z --end 2026-08-25T01:20:00Z
 *
 * Writes JSON plus a markdown table into `load-test/results/<timestamp>/`, so a run's
 * numbers survive the terminal scrollback they were read in.
 */
import {
  CloudWatchClient,
  GetMetricDataCommand,
  type MetricDataQuery,
} from '@aws-sdk/client-cloudwatch';
import { RDSClient, DescribeDBClustersCommand } from '@aws-sdk/client-rds';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createLogger, optionalEnv } from '@bmscore/shared';

const logger = createLogger({ service: 'loadtest-metrics' });

const STAGE = optionalEnv('BMSCORE_STAGE', 'dev');
const REGION = optionalEnv('AWS_REGION', 'af-south-1');

const cw = new CloudWatchClient({ region: REGION });
const rds = new RDSClient({ region: REGION });

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function window_(): { start: Date; end: Date } {
  const explicitStart = arg('start');
  const explicitEnd = arg('end');
  if (explicitStart) {
    return { start: new Date(explicitStart), end: new Date(explicitEnd ?? Date.now()) };
  }
  const minutes = Number(arg('minutes') ?? '20');
  const end = new Date();
  return { start: new Date(end.getTime() - minutes * 60_000), end };
}

/** One CloudWatch series. `stat` may be an ExtendedStatistic such as p95. */
function query(
  id: string,
  namespace: string,
  metricName: string,
  dimensions: Record<string, string>,
  stat: string,
  period = 60,
): MetricDataQuery {
  return {
    Id: id,
    MetricStat: {
      Metric: {
        Namespace: namespace,
        MetricName: metricName,
        Dimensions: Object.entries(dimensions).map(([Name, Value]) => ({ Name, Value })),
      },
      Period: period,
      Stat: stat,
    },
    ReturnData: true,
  };
}

function sanitise(id: string): string {
  // CloudWatch query ids must match ^[a-z][a-zA-Z0-9_]*$.
  return `m${id.replace(/[^a-zA-Z0-9]/g, '_')}`;
}

interface Series {
  label: string;
  unit: string;
  values: number[];
}

function summarise(values: readonly number[]): {
  avg: number;
  max: number;
  p95: number;
  n: number;
} {
  if (values.length === 0) return { avg: 0, max: 0, p95: 0, n: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const avg = values.reduce((sum, v) => sum + v, 0) / values.length;
  return {
    avg,
    max: sorted.at(-1)!,
    p95: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!,
    n: values.length,
  };
}

async function main(): Promise<void> {
  const { start, end } = window_();
  logger.info('collecting load-test metrics', {
    start: start.toISOString(),
    end: end.toISOString(),
    stage: STAGE,
  });

  const clusters = await rds.send(new DescribeDBClustersCommand({}));
  const ours = (clusters.DBClusters ?? []).filter((c) =>
    (c.DBClusterIdentifier ?? '').startsWith(`bms-${STAGE}-`),
  );

  const queries: MetricDataQuery[] = [];
  const labels = new Map<string, { label: string; unit: string }>();

  const add = (
    key: string,
    label: string,
    unit: string,
    ns: string,
    metric: string,
    dims: Record<string, string>,
    stat: string,
  ) => {
    const id = sanitise(key);
    labels.set(id, { label, unit });
    queries.push(query(id, ns, metric, dims, stat));
  };

  // --- ECS: is the application the bottleneck? -----------------------------
  for (const service of ['api', 'web', 'worker']) {
    const dims = { ClusterName: `bmscore-${STAGE}`, ServiceName: `bmscore-${STAGE}-${service}` };
    add(`cpu_${service}`, `ECS ${service} CPU`, '%', 'AWS/ECS', 'CPUUtilization', dims, 'Average');
    add(`mem_${service}`, `ECS ${service} memory`, '%', 'AWS/ECS', 'MemoryUtilization', dims, 'Average');
  }

  // --- Aurora, per cluster: or is the database? ----------------------------
  for (const cluster of ours) {
    const id = cluster.DBClusterIdentifier!;
    const dims = { DBClusterIdentifier: id };
    const short = id.replace(`bms-${STAGE}-`, '');
    add(`acu_${id}`, `ACU ${short}`, 'ACU', 'AWS/RDS', 'ServerlessDatabaseCapacity', dims, 'Average');
    add(`acumax_${id}`, `ACU peak ${short}`, 'ACU', 'AWS/RDS', 'ServerlessDatabaseCapacity', dims, 'Maximum');
    add(`conn_${id}`, `Connections ${short}`, 'conns', 'AWS/RDS', 'DatabaseConnections', dims, 'Maximum');
    add(`commit_${id}`, `Commit latency ${short}`, 'ms', 'AWS/RDS', 'CommitLatency', dims, 'Average');
  }

  // --- SQS: is the worker keeping up? --------------------------------------
  for (const [key, queueName] of [
    ['queue', `bmscore-${STAGE}-workflow-events.fifo`],
    ['dlq', `bmscore-${STAGE}-workflow-events-dlq.fifo`],
  ] as const) {
    const dims = { QueueName: queueName };
    add(`visible_${key}`, `SQS ${key} visible`, 'msgs', 'AWS/SQS', 'ApproximateNumberOfMessagesVisible', dims, 'Maximum');
    add(`age_${key}`, `SQS ${key} oldest message`, 's', 'AWS/SQS', 'ApproximateAgeOfOldestMessage', dims, 'Maximum');
  }

  const results: Record<string, Series> = {};
  // GetMetricData caps at 500 queries per call; this is far under, but chunk anyway so
  // adding a dozen tenants later does not silently truncate the report.
  for (let i = 0; i < queries.length; i += 100) {
    const chunk = queries.slice(i, i + 100);
    const response = await cw.send(
      new GetMetricDataCommand({
        MetricDataQueries: chunk,
        StartTime: start,
        EndTime: end,
        ScanBy: 'TimestampAscending',
      }),
    );
    for (const series of response.MetricDataResults ?? []) {
      const meta = labels.get(series.Id!);
      if (!meta) continue;
      results[series.Id!] = {
        label: meta.label,
        unit: meta.unit,
        values: (series.Values ?? []).map(Number),
      };
    }
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.resolve('load-test', 'results', stamp);
  mkdirSync(dir, { recursive: true });

  const rows: string[] = [
    `# Load-test metrics`,
    ``,
    `Window: ${start.toISOString()} → ${end.toISOString()}`,
    `Region: ${REGION}  Stage: ${STAGE}`,
    ``,
    `| Metric | Unit | Avg | p95 | Max | Points |`,
    `| ------ | ---- | --- | --- | --- | ------ |`,
  ];

  for (const series of Object.values(results)) {
    const s = summarise(series.values);
    if (s.n === 0) {
      rows.push(`| ${series.label} | ${series.unit} | — | — | — | 0 |`);
      continue;
    }
    rows.push(
      `| ${series.label} | ${series.unit} | ${s.avg.toFixed(2)} | ${s.p95.toFixed(2)} | ` +
        `${s.max.toFixed(2)} | ${String(s.n)} |`,
    );
  }

  const markdown = `${rows.join('\n')}\n`;
  writeFileSync(path.join(dir, 'metrics.md'), markdown);
  writeFileSync(
    path.join(dir, 'metrics.json'),
    `${JSON.stringify({ start, end, region: REGION, stage: STAGE, results }, null, 2)}\n`,
  );

  console.log(`\n${markdown}`);
  logger.info('wrote metrics', { dir });
}

main().catch((error: unknown) => {
  logger.error('could not collect metrics', { error });
  process.exit(1);
});

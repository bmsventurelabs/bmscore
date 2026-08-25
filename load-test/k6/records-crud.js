/**
 * Record reads and writes per second (plan.md Phase 6 load-test list).
 *
 * This is the operation the platform does most: everything else in the product — a
 * workflow trigger, an agent tool call, a dashboard — ultimately reads or writes a
 * record. Sizing anything else before this is guesswork.
 *
 * The mix is deliberately read-heavy (roughly 4:1). An operations platform is one where
 * people look things up far more often than they change them, and a 50/50 mix would
 * overstate write load and oversize the database on the strength of it.
 *
 *   k6 run -e K6_API_URL=https://... load-test/k6/records-crud.js
 *
 * `setup()` creates the collection once and hands its key to every VU, so the run
 * measures record operations rather than schema creation — SchemaManager issues real DDL
 * and would dominate the numbers otherwise.
 */
import { Trend, Counter } from 'k6/metrics';
import { http, BASE, SHARED, partyFor, authHeaders, org, expectOk, COMMON_THRESHOLDS } from './config.js';

const readLatency = new Trend('record_read_ms', true);
const writeLatency = new Trend('record_write_ms', true);
const listLatency = new Trend('record_list_ms', true);
const writes = new Counter('record_writes');
const reads = new Counter('record_reads');

export const options = {
  scenarios: {
    crud: {
      executor: 'ramping-vus',
      startVUs: 0,
      // Three plateaus, each held long enough to be a steady state rather than a spike.
      // The knee — where p95 stops being flat — is what sizing is derived from, and it
      // shows up as the difference *between* plateaus, so each must be comparable.
      // 10/25/50 found no knee at all — p95 stayed flat across all three, which means
      // those plateaus sit below the bend rather than around it. Extrapolating from
      // three points on a straight line would produce a confidently linear model of a
      // system nobody has yet seen behave non-linearly. 100 and 200 are here to find
      // where it stops being linear, which is the only number worth sizing from.
      stages: [
        { duration: '30s', target: 10 },
        { duration: '90s', target: 10 },
        { duration: '30s', target: 25 },
        { duration: '90s', target: 25 },
        { duration: '30s', target: 50 },
        { duration: '90s', target: 50 },
        { duration: '30s', target: 100 },
        { duration: '90s', target: 100 },
        { duration: '30s', target: 200 },
        { duration: '2m', target: 200 },
        { duration: '30s', target: 0 },
      ],
      gracefulRampDown: '30s',
    },
  },
  thresholds: {
    ...COMMON_THRESHOLDS,
    // Deliberately generous: this is a measurement run, not a pass/fail gate. A
    // threshold tight enough to fail would stop the run before the knee is visible,
    // which is the one thing it exists to find.
    'record_read_ms': ['p(95)<3000'],
    'record_write_ms': ['p(95)<5000'],
  },
};

/** One collection per party, created once, reused by every VU. */
export function setup() {
  const collections = {};

  for (const party of SHARED) {
    const created = http.post(
      org(party, '/collections'),
      JSON.stringify({
        name: `Load Work Orders ${Date.now()}`,
        fields: [
          { name: 'Title', type: 'text', required: true },
          { name: 'Status', type: 'single_select', options: { choices: ['Open', 'Closed'] } },
          { name: 'Notes', type: 'text' },
        ],
      }),
      authHeaders(party),
    );

    if (created.status !== 201 && created.status !== 200) {
      throw new Error(
        `setup: could not create a collection for ${party.organisationId}: ` +
          `${created.status} ${created.body}`,
      );
    }

    const collection = JSON.parse(created.body).collection;
    // Seed a handful so the very first reads are not against an empty table, which
    // would flatter read latency for the first few seconds of the run.
    const seeded = [];
    for (let i = 0; i < 20; i += 1) {
      const row = http.post(
        org(party, `/collections/${collection.key}/records`),
        JSON.stringify({ title: `Seed ${i}`, status: 'Open', notes: 'seeded by k6 setup' }),
        authHeaders(party),
      );
      if (row.status === 201 || row.status === 200) seeded.push(JSON.parse(row.body).record.id);
    }

    collections[party.organisationId] = { key: collection.key, seeded };
  }

  return { collections };
}

export default function records(data) {
  const party = partyFor(__VU);
  const fixture = data.collections[party.organisationId];
  if (!fixture) return;

  const roll = __ITER % 5;

  if (roll === 0) {
    // Write: the expensive path — insert plus a transactional outbox row, committed
    // together. This is what actually sizes Aurora write capacity.
    const response = http.post(
      org(party, `/collections/${fixture.key}/records`),
      JSON.stringify({
        title: `VU ${__VU} iteration ${__ITER}`,
        status: 'Open',
        notes: 'written under load',
      }),
      authHeaders(party),
    );
    writeLatency.add(response.timings.duration);
    writes.add(1);
    expectOk(response, 'create record');
    return;
  }

  if (roll === 1) {
    // A filtered, paginated query — the shape the Data grid issues.
    const response = http.post(
      org(party, `/collections/${fixture.key}/records/query`),
      JSON.stringify({
        filters: [{ field: 'status', operator: 'eq', value: 'Open' }],
        match: 'all',
        limit: 25,
      }),
      authHeaders(party),
    );
    listLatency.add(response.timings.duration);
    reads.add(1);
    expectOk(response, 'query records');
    return;
  }

  // Point read of a known row.
  const id = fixture.seeded[__ITER % fixture.seeded.length];
  const response = http.get(
    org(party, `/collections/${fixture.key}/records/${id}`),
    authHeaders(party),
  );
  readLatency.add(response.timings.duration);
  reads.add(1);
  expectOk(response, 'get record');
}

export function handleSummary(data) {
  return { stdout: JSON.stringify(data.metrics, null, 2) };
}

export { BASE };

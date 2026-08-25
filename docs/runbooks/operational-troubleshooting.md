# Runbook — operational troubleshooting

**Phase 6, Stage E. The other half of `docs/runbooks/aurora-tenant-restore.md`:** that one
covers losing data, this one covers everything that goes wrong without losing any.

Each section is written the same way — **what you see**, **what it usually is**, **how to
confirm**, **what to do** — because the hard part at 2am is not fixing the problem, it is
telling two problems apart that look identical from the outside.

Start at the platform dashboard. Nearly everything here is visible on it:

```text
https://af-south-1.console.aws.amazon.com/cloudwatch/home?region=af-south-1#dashboards:name=bmscore-<stage>-platform
```

---

## The queue is growing and nothing is being processed

**What you see.** `bmscore-<stage>-workflow-queue-stalled` alarms. Queue depth climbing,
oldest-message age past five minutes, workflow runs stuck in `running`.

**What it usually is.** One of three things, and they need opposite responses:

| Cause                                                   | Distinguishing sign                                                                        |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| No worker is running                                    | ECS worker `runningCount` is 0, worker CPU flat at zero                                    |
| A handler is failing and messages are being redelivered | Worker CPU busy, DLQ filling, `NumberOfMessagesDeleted` near zero while `Received` is high |
| The workers are simply behind                           | CPU high, messages _are_ being deleted, depth rising more slowly than it is being drained  |

**How to confirm.**

```bash
aws ecs describe-services --cluster bmscore-<stage> --services bmscore-<stage>-worker --query 'services[0].[runningCount,desiredCount,events[0].message]'
```

```bash
aws logs tail /bmscore/<stage>/worker --since 15m --filter-pattern '{ $.level = "error" }'
```

**What to do.**

- **No worker**: check the service events above for a task that cannot start — almost
  always an image pull failure or a task role that lost a permission. The worker scales on
  queue backlog, so it should have scaled _out_, not to zero; a `desiredCount` of 0 means
  something set it there.
- **Failing handler**: the error log names the tenant and the event. Fix forward if it is
  a code defect. If one poisonous message is blocking a group, let it reach the DLQ (five
  deliveries) rather than fighting it — FIFO ordering means it blocks only its own
  message group, not the queue.
- **Behind**: nothing to do. It scales on backlog per task, up to four tasks. If it is
  pinned at four and still behind, that is a capacity finding and belongs in a load test,
  not in an incident.

---

## The DLQ has messages in it

**What you see.** `bmscore-<stage>-workflow-dlq-not-empty`. Any message here has failed
five deliveries, and Stage B never saw a _second_ delivery, so this is never noise.

**How to confirm.** Read one without consuming it:

```bash
aws sqs receive-message --queue-url $(aws sqs get-queue-url --queue-name bmscore-<stage>-workflow-events-dlq.fifo --query QueueUrl --output text) --max-number-of-messages 1 --visibility-timeout 0
```

The body carries the tenant id, the event type and the record. Search the worker log for
that record id to find the five failures.

**What to do.** Fix the cause, then redrive. There is no automatic redrive: replaying a
workflow event is safe (the runner is idempotent on the event's id), but replaying it into
the _same_ defect just refills the DLQ. Messages are retained for 14 days, so there is
time to fix first and redrive after.

---

## A tenant is stuck in `provisioning`

**What you see.** A user signed up, the API returned 202, and their organisation never
became usable. `bmscore-<stage>-tenant-provisioning-failed` may or may not have fired —
a _stalled_ execution does not fail.

**How to confirm.**

```bash
aws stepfunctions list-executions --state-machine-arn <tenant-provisioning arn> --status-filter RUNNING
```

```bash
aws logs tail /bmscore/<stage>/provisioning-task --since 30m
```

**What to do.** The state machine is idempotent by construction — every step catches its
"already exists" error and continues — so **the fix for almost everything here is to start
it again with the same input**. It will find what it already made and carry on. That
property was proven on real AWS in Stage A (`pnpm verify:provisioning-resilience`), and it
is why there is no "clean up the half-built tenant" procedure.

Two exceptions worth knowing:

- **A failure inside the ECS provisioning task** (migrations, role creation) shows in the
  task log, not the execution history. The execution just reports `States.TaskFailed`.
- **An IAM denial** does not resolve itself on retry. The message names the action; grant
  it and re-run.

---

## Everything is slow

**What you see.** `bmscore-<stage>-api-latency-p95`. Possibly `api-cpu-saturated` too.

**What it usually is.** API task CPU. Stage B measured this precisely: one task at 0.5
vCPU serves ~120 req/s with p95 at 42 ms, bends at ~218 req/s where p95 reaches 203 ms,
and saturates at 85% CPU. **Aurora was never the constraint** — it peaked at 5 ACU of a 16
ACU ceiling with commit latency flat at 0.78 ms.

**How to confirm.** On the platform dashboard, compare the _Service CPU_ panel with the
tenant dashboard's _Capacity (ACU)_ panel. If CPU is high and ACU is not, it is the
application. If both are low and latency is still high, it is neither — look at the client
side, where Stage B measured a ~400 ms floor from CloudFront and geography that no
server-side change will move.

**What to do.** If CPU is high and the task count is not rising, autoscaling is the
problem, not capacity: check the service's scaling activities. If it is pinned at its
ceiling of six tasks, that is a real capacity finding.

---

## A tenant's database is refusing connections

**What you see.** 500s for one organisation while every other tenant is fine.

**What it usually is.** Three candidates, and the shared cluster makes the third real:

- **The cluster is paused.** `economy` scales to zero ACU. The first connection wakes it
  and takes a few seconds; connections during the wake can fail.
- **Credentials rotated.** The pool authenticates once and caches; a rotated secret
  invalidates it. `TenantConnectionManager` drops a pool whose secret reference changed,
  but not one whose secret _contents_ changed underneath the same ARN.
- **`max_connections` on a shared cluster.** Pools are per tenant, not per cluster, so a
  shared cluster's connection count is the sum of every tenant on it. This is the one risk
  Stage B could not measure — the run had two tenants — and `bmscore-<stage>-shared-cluster-connections`
  exists specifically to catch it.

**How to confirm.**

```bash
aws rds describe-db-clusters --db-cluster-identifier <cluster> --query 'DBClusters[0].[Status,ServerlessV2ScalingConfiguration]'
```

Then the tenant dashboard's _Connections — shared clusters_ panel.

**What to do.** A paused cluster needs nothing. Connection pressure needs either fewer
tenants on that cluster (`pnpm plan:change <org> upgrade` moves one to its own) or a
second shared cluster — note that `shared_clusters` is a table with no placement logic, so
a second one is a manual bootstrap plus a manual placement today.

---

## The shared cluster is full

**What you see.** New trial signups landing on a cluster already carrying too many
tenants. Nothing automatic tells you this: `tenant_count` is advisory and `status: 'full'`
is an operator stop sign that nothing sets on its own.

**What to do.**

1. Mark it full so no further tenants are placed there — set `status` to `full` on the
   `shared_clusters` row.
2. Bootstrap another: `SHARED_CLUSTER_ID=<id> pnpm shared-cluster:up`.
3. Move a heavy tenant off it: `pnpm plan:change <organisationId> upgrade --plan pro`.

Step 3 runs the shared→dedicated state machine, which `pg_dump`s the tenant's database out
and `pg_restore`s it into a new cluster. **It has never run on real AWS** — verify it on a
disposable tenant before using it on a customer's.

---

## Agent steps are failing

**What you see.** Workflow runs failing at their first step. Every starter template opens
with an `agent.run`, so this reads as "workflows are broken".

**What it usually is.** Bedrock, in one of three ways that produce different errors:

| Error                                  | Meaning                                                                                                                                |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `AccessDeniedException` naming a model | The account has not been granted that model — a Marketplace entitlement or a use-case form, neither of which any discovery API reports |
| `ThrottlingException`                  | The account's tokens-per-minute quota. `bmscore-<stage>-bedrock-quota-pressure` warns before this at 80%                               |
| `ValidationException`                  | Usually a model id that exists but is not enabled in this region                                                                       |

**How to confirm.** `pnpm bedrock:check` probes each catalogue model for real and prints
which ones this account can actually invoke, along with the `BEDROCK_ALLOWED_MODELS` value
that matches.

**What to do.** Narrow `BEDROCK_ALLOWED_MODELS` to what works, or request the quota. Note
that **agent throughput has never been load tested** — Bedrock was gated on this account
until the day of the Stage B run — so a throttle under real load is unmapped territory
rather than a known limit.

---

## A control-plane table is throttling

**What you see.** `bmscore-<stage>-control-plane-read-throttled` or its write twin.

**Why it matters more than it looks.** Tenant resolution reads the tenant registry on
_every_ authenticated request. A read throttle there is felt platform-wide, not in one
feature. Writes are narrower — signup and provisioning.

**What to do.** The tables are on-demand billing, which scales automatically but not
instantly: a burst that outruns the table's current capacity throttles for a minute or two
and then stops. If it does not stop, it is not a burst — check for a hot partition, which
here would mean one organisation being read far more than the rest.

---

## Nothing is wrong but the bill is

Aurora is where the money is, and idle tenants are where the surprise is.

- `economy` scales to zero and pauses; `standard` and `enterprise` floor at 0.5 ACU.
  Nothing pauses while a connection is open, which is why pools are evicted on idle.
- **Every active tenant is woken hourly** by the usage aggregator sweep, whether or not it
  did anything. That is a known gap: there is no resident-tenants-only fast path the way
  the outbox reconciler has one.
- `pnpm infra:down` tears down the dev stage completely, including tenant clusters that
  CloudFormation has never heard of.

```bash
BMSCORE_STAGE=dev pnpm infra:down
```

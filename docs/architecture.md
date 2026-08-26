# Architecture

What bmscore is, how a request moves through it, and which parts were built the way they
are because a measurement said so.

This document is the authority on _what exists_. The authority on _why_ is
[`decisions.md`](./decisions.md); the original statement of intent is archived at
[`archive/plan.md`](./archive/plan.md) and is history rather than instruction. Where this
document and that one differ, this one is right — and every material difference is also
recorded in the README's deviations table.

---

## 1. The one-sentence version

**One organisation gets an isolated PostgreSQL database, its own login role and its own S3
bucket. Everything else is shared, and tenancy is resolved per request rather than by
routing.**

```text
                        CloudFront
                             │
                            ALB
                 ┌───────────┴───────────┐
          Next.js web                Fastify API ──────┐
          (Fargate)                   (Fargate)        │
                                                       │  outbox → SQS FIFO
                                          Worker ◄─────┘
                                         (Fargate)
                                              │
                                       TenantRuntime
                                              │
                                 Tenant Registry (DynamoDB)
                                              │
                    ┌─────────────────────────┼─────────────────────────┐
              Organisation A            Organisation B            Organisation C
          Aurora cluster + bucket   Aurora cluster + bucket   ┐
                                                              ├─ shared Aurora cluster,
                                                              ┘  one database each
```

Three services, one of each kind, serving every tenant. No per-tenant deployment exists
anywhere in the system — that is the property the whole design is organised around, and
acceptance criterion 25 is checked by comparing ECS deployment ids before and after a run
that creates collections, agents and workflows.

---

## 2. Tenancy, and the one chokepoint

Every authenticated request passes through `getTenantRuntime`. It resolves, in order:

1. **Who** — a Cognito access token, verified per request.
2. **Which organisation** — a membership row in DynamoDB, which also carries the role.
3. **Which database** — the tenant registry row: cluster endpoint, database name, and a
   _reference_ to the credentials secret. The password itself is never in the registry.
4. **Which pool** — `TenantConnectionManager`, keyed by **tenant id, never by endpoint**.
   Two tenants that somehow resolved to the same host must still never share a pool.

Everything downstream — `RecordEngine`, `AgentFactory`, `WorkflowCompiler` — takes that
runtime as an argument. None of them can reach a database without one, which is what makes
"could this code touch the wrong tenant?" a question with a structural answer rather than
a review answer.

Two consequences worth knowing because they show up in operations:

- **A changed endpoint is a runtime switch.** The pool is dropped when the registry's
  endpoint no longer matches the cached one. That is what makes the restore runbook's
  cutover a single DynamoDB attribute rather than a deployment.
- **A rotated secret _reference_ invalidates the pool; rotated _contents_ under the same
  ARN do not.** See the troubleshooting runbook.

### Dedicated and shared clusters

```text
dedicated   one organisation, one Aurora cluster       pro, enterprise
shared      many organisations, one Aurora cluster     trial, free, starter
            — still one database and one login role each, still one bucket each
```

`plan.md` §2 made dedicated the only option; shared was added (Appendix F) so a trial
tenant need not carry a cluster of its own. **What isolation means is identical in both**:
a role that can reach exactly one database. `pnpm verify:isolation` runs the same checks
either way.

The asymmetry that matters is recovery, not isolation: a point-in-time restore rewinds a
_cluster_, so a shared tenant cannot be restored without rewinding its neighbours. See
`runbooks/aurora-tenant-restore.md`.

---

## 3. The lifecycle of a write

This is the path most of the system exists to serve.

```text
1  POST /records                    API, inside one transaction:
                                      INSERT the record
                                      INSERT the outbox row
2  commit                           both or neither — this is why there is an outbox
                                    rather than a publish call
3  OutboxReconciler                 sweeps committed-but-unpublished rows
4  SQS FIFO                         message group = the record's history, so one
                                    record's events stay ordered
5  Worker receives                  dispatches on a discriminated `type`
6  WorkflowRunner                   idempotent on the event id: a redelivery finds the
                                    run it already started
7  LangGraph                        executes the compiled definition, checkpointing to
                                    the tenant's own `langgraph` schema
8  approval.request                 the graph *interrupts*. State is in Postgres, not in
                                    worker memory
9  … a human decides …              the worker can restart, deploy, or die here
10 POST /approvals/:id/decide       enqueues a resume signal
11 Worker resumes the same thread   from the checkpoint, not from the beginning
```

Steps 8-11 are the reason workflow state lives in the tenant's database. An interrupt held
in memory would make "the worker can restart" false, and criteria 15-18 exist to prove it
is true.

Measured, Stage B: median event-to-terminal **1.9 s**, p95 **2.6 s**, at 60 events/minute
with the queue never holding a message. That time is dominated by the SQS long-poll cycle,
not by processing.

---

## 4. What is data and what is code

The product's central claim is that a customer can add a collection, an agent and a
workflow without anyone deploying anything. That works because those three things are rows
in the tenant's database, not code:

| Concept    | Where it lives                                                                 | What executes it              |
| ---------- | ------------------------------------------------------------------------------ | ----------------------------- |
| Collection | Real PostgreSQL tables, created by DDL at request time                         | `RecordEngine`, generically   |
| Field      | A row in `core.fields` plus a real column                                      | the same                      |
| Agent      | `core.agents` / `core.agent_versions`, with explicit per-collection grants     | `AgentFactory`, on Bedrock    |
| Workflow   | `core.workflow_versions.definition`, our own JSON format                       | compiled to LangGraph per run |
| Trigger    | `core.workflow_triggers`, plus an EventBridge schedule for `schedule` triggers | the worker                    |

The workflow format has **no expression grammar** — a value is a literal or a `$ref` path
lookup, and nothing else. That ceiling is deliberate: the moment it grows arithmetic or
function calls it becomes user-supplied code, which would have to be sandboxed.

Two things follow that surprise people:

- **DDL happens on the request path.** Creating a collection creates a table. It is fast,
  it is transactional, and it is the whole point.
- **Identifier safety is structural.** Tenant-supplied names never reach SQL as text; they
  are mapped through `core.collections`/`core.fields` to derived identifiers, and the
  identifier layer is separately tested against hostile names.

---

## 5. The stacks

Seven CDK stacks, one dependency direction:

```text
Network ──┬──> TenantProvisioning ──> SharedCompute ──> Observability
ControlPlane ─┘                     ┌──┘
Auth ───────────────────────────────┘
Messaging ──────────────────────────┘
```

| Stack                  | Holds                                                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| **Network**            | VPC, isolated subnets, security groups, **and the ECS cluster**                                                                       |
| **ControlPlane**       | Seven DynamoDB tables: organisations, memberships, tenant registry, provisioning jobs, usage, template installations, shared clusters |
| **Auth**               | Cognito user pool and client                                                                                                          |
| **Messaging**          | The FIFO workflow queue, its DLQ, the EventBridge schedule group and the role schedules assume                                        |
| **TenantProvisioning** | Three Step Functions state machines — provision, install template, upgrade shared→dedicated — and the one-shot ECS task they run      |
| **SharedCompute**      | ALB, CloudFront, the three Fargate services and their autoscaling                                                                     |
| **Observability**      | Two dashboards, sixteen alarms, one SNS topic                                                                                         |

The ECS cluster lives in **Network** rather than SharedCompute on purpose: tenant
provisioning needs to run a task, and SharedCompute needs the provisioning state machine's
ARN. Putting the cluster with the compute would make that a cycle.

Tenant infrastructure — the Aurora clusters, the buckets, the secrets — is created by the
**state machine at runtime**, so CloudFormation has never heard of it. That is why
`pnpm infra:down` runs a teardown script before `cdk destroy`; destroying the stacks alone
would leave every tenant cluster running and billing.

---

## 6. Capacity, as measured

Every number here came out of Stage B (`docs/load-test-results.md`). The headline finding
was that the architecture's expected bottleneck was not the real one.

|                         | Measured                                                       | Consequence                                              |
| ----------------------- | -------------------------------------------------------------- | -------------------------------------------------------- |
| One API task, 0.5 vCPU  | ~120 req/s at p95 42 ms; knee at ~218 req/s                    | The constraint is API CPU                                |
| Aurora under that load  | 5 ACU peak of a 16 ACU ceiling, commit latency flat at 0.78 ms | **Not the constraint.** Capacity policies unchanged      |
| DB connections          | 13 peak                                                        | Pool sizes unchanged                                     |
| Worker at 60 events/min | 11% CPU, queue empty throughout                                | Worker count is an availability decision, not throughput |
| SQS                     | never held a message                                           | Visibility timeout and DLQ threshold unchanged           |

What changed as a result was **availability, not capacity**: every service ran a single
task, so one task dying was a total outage. All three now run a minimum of two with
target-tracking autoscaling — the API on request count and CPU, the worker on queue
backlog per task, because a worker blocked on long-poll looks exactly like an idle one and
a CPU-targeted policy would never fire.

One floor did move: the `enterprise` capacity policy's 2 ACU minimum became 0.5. It could
not pause, so it billed roughly $47 a week to sit idle, and the measurement showed it
bought nothing.

**Not measured, and therefore not designed around:** agent throughput (Bedrock was account
-gated until the day of the test), many-tenant connection pressure (the run used two
tenants and pools are per tenant), sustained soak beyond 11 minutes, and failure injected
_during_ load.

---

## 7. Recovery

|                 |                                                                    |
| --------------- | ------------------------------------------------------------------ |
| Recovery window | **14 days**, any point in time within it                           |
| Granularity     | One tenant — one cluster restored alone                            |
| Files           | Bucket versioning, same 14-day window on noncurrent versions       |
| Control plane   | DynamoDB PITR on every table (non-ephemeral stages)                |
| Mechanism       | Restore into a **new** cluster; Aurora PostgreSQL has no Backtrack |
| Proven          | Stage D, 7/7, 9 minutes — `runbooks/aurora-tenant-restore.md`      |

The two windows are equal on purpose. Rewinding records a fortnight while files only go
back a week would restore a tenant to a state that never existed.

---

## 8. Where the seams are

Honest list of the places this architecture is thinner than it looks:

- **No plan enforcement.** A `free` tenant has the same limits a `pro` one does.
  `plan.md` §38's `TenantExecutionPolicy` is specified and unimplemented.
- **No placement logic for shared clusters.** Every shared tenant lands on `default`.
  `shared_clusters` is a table so a pool is additive later; nothing populates it.
- **No cross-organisation operator identity.** All three roles are scoped to one
  organisation, so plan changes and restores are scripts, not API routes. That is
  deliberate — the honest alternative is building an operator identity with its own
  security review.
- **Nothing prunes LangGraph checkpoints or orphaned S3 objects.**
- **The shared→dedicated upgrade has never run on real AWS.**
- **`apps/web` has no component or end-to-end tests.**

Each of these is in the README's "Still open" list too, with more detail.

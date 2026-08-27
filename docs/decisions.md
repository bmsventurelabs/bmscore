# Decisions and constraints

What a person or agent needs in their head before changing this codebase.

Everything here is distilled from the original specification and its six phases of
implementation records, which are archived verbatim at
[`archive/plan.md`](./archive/plan.md). This document keeps the parts that still bind:
the rules, the decisions worth knowing before you overturn them, and the environment
facts that each cost a failed deploy to learn. The build sequencing, the per-phase
narratives and the instructions written for the original build agent are not here,
because they no longer describe anything you can act on.

Companion documents:
[`architecture.md`](./architecture.md) (what exists) ·
[`load-test-results.md`](./load-test-results.md) (measured numbers) ·
[`acceptance-results.md`](./acceptance-results.md) (what was proven) ·
[`runbooks/`](./runbooks/) (what to do when it breaks).

---

## 1. Invariants

Eleven rules. Each one, if broken, breaks something the product is for — and most would
break it quietly.

**1. One organisation gets one database, one login role, one bucket.** Whether it also
gets its own Aurora _cluster_ is a plan decision (§7 below). Isolation does not mean "own
cluster"; it means **a role that can reach exactly one database**. That definition is
what `pnpm verify:isolation` asserts, identically for both placements.

**2. Tenancy resolves per request, through `getTenantRuntime`.** Never by routing, never
by a per-tenant deployment, never by a second copy of the resolution logic. Everything
downstream takes **one resolved scope object** as an argument, which is what makes "could
this touch the wrong tenant?" a structural question rather than a review question.

Since workspaces, that object is a `WorkspaceScope` and it _contains_ the `TenantRuntime`
rather than travelling beside it — a pair of arguments could be mismatched, and a
`workspaceId` field on the cached runtime would be §6.1 all over again. One producer, one
argument; the mechanism is unchanged, only its shape.

**3. A browser-supplied organisation id is never authorisation.** Membership is resolved
server-side, every request.

**4. Customer-supplied names never become SQL identifiers.** A collection called
`"; DROP TABLE …; --` is a legal collection name. Names are metadata; identifiers are
generated (`collection_12`, `field_101`) and re-validated against `^[a-z][a-z0-9_]*$`
immediately before they reach SQL.

**5. Agents never get raw SQL, and prompt text is never authorisation.** Every tool
invocation independently verifies tenant, workspace, user, agent, collection and
permission. An agent's stored grants are **intersected** with what its workspace can
reach, never unioned — see §1.11. An agent cannot reach `SchemaManager` at all.

**6. A record mutation and its outbox event commit atomically.** Publishing happens
_after_ commit and is allowed to fail — the reconciler exists for exactly that. A design
that publishes inside the transaction, or that treats a publish failure as fatal, breaks
the guarantee this is built to give.

**7. Workflow state lives in the tenant's database, never in worker memory.** Approvals
and waits park as LangGraph checkpoints plus rows in `core.approvals` /
`core.workflow_waits`. No process stays open waiting for a human.

**8. Secrets stay where they belong.** Tenant database passwords are never in DynamoDB
(the registry holds a secret _reference_), never in a log, never in the browser.

**9. Tenant databases have no route from outside the VPC.** There is no NAT gateway and
nothing needs one. This is why the restore runbook validates _after_ the cutover, and why
a bastion host is a security decision rather than a convenience.

**10. The tenant application role is derived per organisation, never fixed.** See §6.2 —
this one was a live cross-tenant defect, not a hypothetical.

**11. A workspace is an authorisation boundary, not an isolation boundary.** Tenant
isolation is enforced by PostgreSQL — a role that reaches exactly one database — and holds
whether or not any of this code is correct. Workspace separation is enforced by
application code: a `workspace_id` predicate that every query has to carry. A bug in a
`WHERE` clause leaks across workspaces; no bug in application code can leak across
tenants.

Say so plainly to anyone who asks, because the UI showing "Sales" and "Operations" side
by side invites the other reading. Three consequences follow:

- A share is a **ceiling, not a grant**. Effective access is always the AND of what the
  caller already had and what the share allows — an agent granted write on a collection
  its workspace can only read gets read. `ReachableSet.intersect` is the one place that
  composition happens.
- **Metadata reads follow shares; DDL follows ownership.** A shared collection is
  readable, and its fields are visible so its records can be rendered — but only the
  owning workspace may add a field to it, rename it or drop it.
- **Relationships never cross a workspace**, even a shared one. A junction table's foreign
  keys outlive a revocable grant, so allowing it would make "revoking a share revokes
  access" false.

---

## 2. Decisions you should know before overturning them

Each of these had an obvious-looking alternative. The alternative is named, because
"why not just…" is the question that brings people back here.

### 2.1 Amazon Bedrock, not OpenRouter

The specification named OpenRouter as the only MVP provider. Bedrock won on three
grounds: it has a VPC interface endpoint, so the platform keeps **zero egress** and needs
no NAT gateway (~$32/month per AZ, billed whether or not an agent ever runs); requests are
SigV4-signed by the task role, so there is **no API key** to provision, rotate or leak;
and usage lands in the same AWS bill that cost-allocation tags already cover.

What was given up is model breadth — the allowlist is Anthropic-only, because that is what
`af-south-1` offers. `ModelFactory` is the single seam if that changes, but the NAT
question comes back with it.

> **"Zero egress" still describes the VPC, and now needs one footnote.** Email cannot be
> reached through an interface endpoint — Resend is not an AWS service — so
> `NotificationsStack` runs three Lambda functions with **no VPC attachment at all**. The
> VPC's egress is unchanged (`natGateways: 0`, isolated subnets with no internet route),
> and §1.9 holds because those functions have no route _into_ the VPC either. The
> boundary between them is an SQS queue. See §2.15.

### 2.2 Templates install on demand, not during provisioning

The specification installed a template inside the provisioning workflow, which would have
made it a once-and-permanent choice. Installing into an already-active tenant means an
owner can install later, install several, or install none; a failed install no longer
fails tenant creation; and it is the same mechanism a tenant-authored template would need.
Organisation creation is completely untouched by templates.

### 2.3 Editing writes a draft; publishing changes what runs

True for both agents and workflows. Without it, a published agent's behaviour would change
the moment someone typed into a form, and the Publish button would mean nothing. The Test
button runs the _published_ version, so what is tested is what tenants get.

### 2.4 Approvals resume in the worker, never in the API request

The API records the decision and enqueues a resume; the worker performs it. If the resume
ran inside the HTTP request, an API task exiting between the two — a deploy, a scale-in, a
crash — would strand an approved run with nothing to retry it. Handing it to the queue
makes retry SQS's problem, and makes "the worker can restart" a property rather than a
hope.

### 2.5 FIFO message groups are `tenant + record`

"A record" is `(collection_id, record_id)` — the collection **id**, not its key. Keys
became unique per workspace rather than per tenant (§2.14), so Sales' `work_orders` record
5 and Operations' `work_orders` record 5 would otherwise collide into one group and
serialise unrelated records behind each other. Ids stay tenant-unique, and survive a
rename.

Validated rather than assumed. The only order-sensitive consumers are wait evaluation,
which reads a record's _latest_ state, and trigger matching, where different records are
independent. Ordering is needed within one record's history and nowhere wider; grouping by
tenant alone would serialise unrelated records behind one hot group for no correctness
gain.

### 2.6 The LangGraph checkpointer borrows the tenant's existing pool

`PostgresSaver.fromConnString` — which every tutorial uses — opens a second, unmanaged
pool per tenant, outside every limit `TenantConnectionManager` establishes. The
`constructor(pool, …)` overload reuses the bounded pool, so checkpoint traffic obeys the
same eviction and drain rules as everything else.

### 2.7 Usage is recomputed per sweep, not incremented

`UsageAggregator` re-reads the whole of today and overwrites the daily row. An incremental
counter needs a durable watermark, and a wrong watermark produces a number nobody can
audit afterwards. Recomputing is idempotent by construction.

### 2.8 Installing a template adds and never removes

Installing over an existing schema brings collections **up to** the template's field list
and stops. A field the tenant added is left alone. Making the schema match the template
exactly would delete columns holding customer data because a template did not mention
them.

### 2.9 Shared clusters are placement, not a different isolation model

`trial`/`free`/`starter` tenants share one Aurora cluster; `pro`/`enterprise` get their
own. A shared tenant still has its own database, role, bucket and LangGraph schema — all
four things the specification siloes. What it gives up is failure scope and capacity,
which are the cluster's rather than its own. One consequence bites operationally: a
point-in-time restore rewinds a _cluster_, so a shared tenant cannot be restored without
rewinding its neighbours.

### 2.10 Downgrading moves no data; upgrading moves data and takes the tenant offline

A failed payment usually is not a departure — expired cards and bank declines arrive as
the same signal — so `downgradeToFree` writes `plan_status: 'downgraded'` and touches no
infrastructure. The honest cost is that a non-paying tenant keeps a dedicated cluster
running, which is why the status exists as something an operator can search for.

Upgrading is built, and **suspends the tenant while it runs**. That is load-bearing rather
than hygiene: `pg_dump` reads a snapshot from when it started, so a write committed
afterwards would be silently absent at cutover. Ordering is chosen so every failure leaves
the tenant working on its _source_ cluster. It is the one operation in the repository that
is not automatically retried — everything else converges on retry by construction, and a
`pg_restore` replayed over a half-restored database does not.

### 2.11 Plan changes are a script, not an API route

All three roles (`owner`, `admin`, `member`) are scoped to one organisation, so there is
no identity that could authorise a cross-organisation operation. Inventing a
platform-operator identity as a side effect of a placement feature would be a security
boundary added without a security review. `pnpm plan:change` calls the same two functions
a billing webhook would.

### 2.12 The recovery window is 14 days, and it is the same for records and files

Aurora backup retention and the S3 noncurrent-version window are deliberately equal.
Rewinding records a fortnight while files only go back a week would restore a tenant to a
state that never existed. Aurora PostgreSQL has no Backtrack, so every restore creates a
**new** cluster — which is what makes the procedure reversible.

### 2.13 Autoscaling is for availability, not capacity

Load testing found one API task already covers the target scale with ~3x headroom; the
exposure was that there was only _one_ of it. So minimums went to two, not because
throughput demanded it. The worker scales on **queue backlog**, not CPU: a worker blocked
on a long poll looks exactly like an idle one, so a CPU-targeted policy would never fire
however deep the backlog got.

### 2.14 Workspaces are keys and predicates, not infrastructure

A workspace divides one tenant into departments. The alternatives were considered and are
worth naming, because each looks cheaper than it is.

**Not a schema, database or role per workspace.** That is what a _tenant_ is, and doing it
again one level down would multiply the Aurora bill by department count, put a
customer-supplied name one refactor away from a SQL identifier (§1.4), and give
`SchemaManager` a search-path problem it does not have. One `data` schema; the workspace
is a column.

**Keys are unique per workspace, not per tenant.** Sales and Operations may both have a
collection called Customers. This is affordable only because physical identifiers have
never been derived from names — backing tables stay `collection_<id>` from a tenant-wide
sequence, so `physical_table` stays tenant-wide UNIQUE and no DDL changed. When a key
matches both something you own and something shared to you, **your own wins**; otherwise
granting a share would silently redirect an existing collection to another department's
data.

**Membership is explicit, and lives in the tenant database.** Organisation membership
stays in DynamoDB and is still the only thing that turns a browser-supplied organisation
id into access (§1.3). Workspace membership is a _second_ gate, consulted only after that
has succeeded — which is why removing someone from the organisation can safely leave
`core.workspace_members` rows behind.

**The gate order is load-bearing.** Tenant first, workspace second. A cross-_tenant_
request therefore still fails as `403 tenant_access_denied`, which is what
`verify:isolation` asserts; an unknown or unreachable _workspace_ fails as `404`, so
workspaces cannot be enumerated one key at a time. Reversing the two would turn the
isolation refusals into 404s and weaken the launch-blocking gate while every test that
only checks "it was refused" kept passing.

**Sharing is per resource and organisation-authorised.** A grant table rather than
"workspace A trusts workspace B", because only the former can answer "what exactly can
Sales see?" without replaying history. Only organisation `owner`/`admin` may grant one: a
share crosses a boundary, so the granter needs authority over both sides, and inventing a
new authority as a side effect of a feature is what §2.11 declines to do. v1 shares
collections only — sharing an _agent_ implicitly shares read of everything it can reach,
and that needs a grant-time UI before it needs a schema.

**A template is installed into a workspace, so its install state is keyed by one.**
`template_installations` moved from sort key `template_key` to
`workspace_template` = `<workspace_key>#<template_key>`. Keyed on the template alone,
Operations installing Maintenance collided with Sales' row and was refused as "already
installed" — an install it had never performed, into a workspace holding none of the
collections. Step Functions cannot call `workspaceTemplateKey`, so the state machine's
failure handler rebuilds the key with `States.Format`; that is the one place the two
definitions can drift.

**The schema landed in two migrations, expand then contract.** `0006` adds the tables and
a defaulted `workspace_id`; `0007` drops the defaults and re-keys the constraints. Both in
one file breaks every insert and upsert at once, forcing the schema and several thousand
lines of callers into a single unreviewable commit.

### 2.15 Email leaves through a queue and a non-VPC Lambda

The alternative was a NAT gateway, and it costs more than money: it would give **every**
task in the isolated subnets general internet egress as a side effect of wanting to send
an invitation. §2.1 declined a NAT for one feature; granting one for another would undo
the reasoning rather than extend it.

So a VPC task publishes to a standard SQS queue — the interface endpoint already exists —
and `apps/email-sender`, deployed three times from one image with no VPC attachment,
consumes it and calls the provider.

The honest cost is stated once so nobody rediscovers it: **email is asynchronous only.**
There is no send-and-await, no synchronous failure, and no way for a request handler to
tell a user "we could not send that". A caller learns the outcome from `email-log` or not
at all.

Two consequences worth knowing before changing anything here:

- **The notifications queue is standard, not FIFO.** Email has no ordering requirement,
  and sharing the FIFO workflow queue would serialise every message behind record events
  and couple delivery to the worker's health. At-least-once delivery is therefore a
  certainty rather than an edge case, and the send log — keyed by `message_id` — is what
  stops a redelivery becoming a second copy in somebody's inbox.
- **Templates resolve at delivery, not at publish.** The queued message names a template
  and carries variables; nothing is rendered until the sender picks it up. That is what
  makes an edit take effect on the next email, including one already queued.

### 2.16 `CustomEmailSender`, not `customMessage`

`customMessage` only rewrites the body — **Cognito still does the sending**, so it keeps
the built-in sender and its low daily cap, which is the entire thing this replaced. The
two are not substitutes, and the cheaper-looking one changes nothing that matters.

The trap is what `CustomEmailSender` requires. A user pool using it encrypts every
one-time code with a KMS key and hands the Lambda **ciphertext**; there is no way to ask
Cognito for plaintext. The function must therefore hold `kms:Decrypt` and do the decoding
itself (`request.code` is base64-encoded ciphertext, not a code).

That trigger sends **directly** rather than publishing, unlike everything else. It holds a
decrypted one-time code, and enqueuing would widen that code's exposure from one
function's memory to a queue with four days of retention, in exchange for nothing — it is
already outside the VPC and can reach the provider itself.

---

## 3. Traps

Environment facts that cost a failure to learn. None are guessable, and most fail in a way
that points somewhere else.

### AWS

| Trap                                                                                                                                                                                                                                                                                                                     | What you see                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| **Step Functions renames SDK fields** — only the first letter of an initialism stays capitalised: `DBClusterIdentifier` → `DbClusterIdentifier`. `action`/`iamAction` keep original casing, which is what makes it easy to get wrong.                                                                                    | `SCHEMA_VALIDATION_FAILED` at **deploy**, never at synth                         |
| **RDS through Step Functions does not resolve default KMS keys.** Both `KmsKeyId` and `MasterUserSecretKmsKeyId` must be named explicitly.                                                                                                                                                                               | `The specified KMS key [null]`                                                   |
| **`rds:CreateDBCluster` authorises against the DB subnet group too**, not just the cluster.                                                                                                                                                                                                                              | AccessDenied naming a `subgrp:` resource you never mentioned                     |
| **Bedrock's published region-compatibility table is wrong.** It listed one model for `af-south-1`; the API returns ten. Query the API, never the documentation.                                                                                                                                                          | A single-model MVP, and a NAT gateway for everything else                        |
| **A `global.*` inference profile needs three IAM ARNs**, one with an **empty region** — routing picks a region at request time, so none can be named.                                                                                                                                                                    | AccessDenied naming a resource the policy author never referenced                |
| **Bedrock gates models four ways** and only one is queryable: IAM, account entitlement, the Anthropic use-case form, and Marketplace subscription permissions. Three of the four surface as `AccessDeniedException`; the use-case gate surfaces as `ResourceNotFoundException`, which reads like a typo in the model id. | `pnpm bedrock:check` is the only answer to "what can this account actually run?" |
| **CloudWatch alarms cannot use `SEARCH` at all** — not even wrapped in `MAX()` or `SUM()`. Dashboards can; alarms cannot.                                                                                                                                                                                                | Stack rollback: `SEARCH is not supported on Metric Alarms`                       |
| **A quoted CloudWatch search term is an exact match, not a prefix.** `"bms-dev-tnt-"` matches a cluster named exactly that, of which there are none.                                                                                                                                                                     | An empty graph that looks like an idle stage                                     |
| **Deleting a cluster with a final snapshot needs `rds:CreateDBClusterSnapshot`** as well as `rds:DeleteDBCluster`.                                                                                                                                                                                                       | Failure half way through, writer already deleted                                 |
| **Deploy and teardown need different permissions.** Deploying delegates to the CDK execution role; teardown deletes tenant resources CloudFormation has never heard of, under your own credentials.                                                                                                                      | `infra:down` fails part way and leaves clusters billing                          |
| **CDK asset staging must exclude `cdk.out`** — it copies the repo tree, and `cdk.out` is inside it. `.dockerignore` does not cover this.                                                                                                                                                                                 | `ENAMETOOLONG`                                                                   |
| **`aws-cdk-lib` has no EventBridge Scheduler endpoint constant.** The service exists; the convenience list does not have it. Use `new ec2.InterfaceVpcEndpointAwsService('scheduler')`.                                                                                                                                  | No route to `CreateSchedule`, because there is no NAT                            |

### Libraries

- **LangGraph's `interrupt()` does not throw.** The type declarations say it propagates a
  `GraphInterrupt`, and `isGraphInterrupt` is exported, which makes a `try`/`catch` look
  obviously right. Probed against 1.4.12, `invoke()` and `stream()` **return normally**,
  exposing pending interrupts as `__interrupt__` and via `getState().next`. A catch-based
  implementation marks every parked run `succeeded` — silent data loss. Verify runtime
  behaviour, not type declarations.
- **A resumed node reruns from its beginning.** Confirmed empirically. Anything before
  `interrupt()` must be safe to repeat, which is why approvals and waits are written
  `ON CONFLICT … DO NOTHING`.
- **`CREATE INDEX CONCURRENTLY` cannot run in a transaction**, so a unique field added to
  a _populated_ collection commits the column first and builds the index after — and must
  drop the `INVALID` index PostgreSQL leaves behind on failure, or a retry collides.
- **node-postgres parses `DATE` at local midnight**, so `2025-03-01` reads back as
  28 February west of UTC. `DATE` columns are cast to text in SQL. `TIMESTAMPTZ` is
  unaffected.
- **`z.record()` is a poor tool parameter** — several providers reject a JSON Schema
  object with no declared properties.

### Local development

- **`tsx watch` does not follow workspace packages.** Apps import `@bmscore/*` by package
  `main`, which is `dist/`. Editing a package while a dev app runs changes nothing the app
  can see. Rebuild and restart. Tests are unaffected — vitest resolves source.
- **A shared column list used by both a single-table query and a joined one must be
  table-qualified**, or the join is untested by construction. It fails as
  `column reference "id" is ambiguous`, at run time, inside the worker.
- **Real AWS credentials are needed locally** now that agents run on Bedrock. DynamoDB
  Local ignores credentials entirely, so omit the fake ones and let the default provider
  chain supply a real profile.
- **`apps/api` has no dotenv loader.** Variables must be exported into the environment.
- **`local://user:password` secret references are honoured only in local mode.** They are
  the one development shortcut selected by _data_ — a registry row's
  `runtime_secret_arn` — rather than by this process's environment, so
  `SecretsManagerCredentialsProvider` re-checks `BMSCORE_RUNTIME_MODE` on the read side
  instead of trusting that only gated code ever writes such a row (§1.8). A test suite
  that connects to the docker-compose Postgres therefore declares
  `env: { BMSCORE_RUNTIME_MODE: 'local' }` in its `vitest.config.ts`; without it the
  suite fails with a refusal rather than a connection error.

---

## 4. Non-goals

Still binding. These are not a backlog — they are things deliberately not built, and
adding one is a scope decision rather than a feature.

**"complex custom RBAC" still means what it says.** Workspaces added
`core.workspace_members` and `core.resource_shares`, which looks adjacent to it and is
not: still three role names, still one total order, still no permission matrix. A
workspace role is the same vocabulary applied to a narrower scope, and organisation
`owner`/`admin` are implicitly admin in every workspace of their organisation so nobody
can lock themselves out. Anything that adds a fourth role, or a per-resource matrix,
would cross the line this list draws.

```text
mobile apps · Deep Agents · multi-agent hierarchies · visual workflow canvas
formulas · rollups · lookups · advanced analytics · BI engine
user JavaScript · raw SQL actions · plugin marketplace
billing/payments · enterprise SSO · SCIM · complex custom RBAC
WhatsApp · Redis · Kafka · Temporal · Kubernetes
multi-region active-active · automatic Aurora tenant migration · custom customer VPCs
predictive maintenance · route optimisation
```

The infrastructure list has a qualifier the others do not: Redis, Kafka, Temporal and
Kubernetes are excluded **unless an actual measured requirement justifies them**. Load
testing has so far justified none of them.

---

## 5. Still open

Current as of the close of Phase 6. Each is a deliberate gap, not an oversight.

**Enforcement**

- **Almost nothing enforces a plan.** The exception is `PlanDefinition.limits.workspaces`,
  checked when a workspace is created and nowhere else. Everything else still stands: a
  `free` tenant has a `pro` tenant's runtime limits, and `trial_days` is recorded and
  never read. `TenantExecutionPolicy` remains the specified home and is still
  unimplemented — carried from Phase 3 through every phase since. A create-time cap does
  **not** discharge it: the gap that matters is one tenant monopolising the worker fleet,
  and counting rows before an INSERT says nothing about that.
- **A shared cluster has no per-tenant capacity fairness.** One trial tenant can saturate
  the shared cluster's ACUs for everyone on it.

**Housekeeping that does not exist**

- **Nothing prunes LangGraph checkpoints**, and **nothing reclaims orphaned S3 objects.**
  The worker has a job runner; both sweeps still need writing.
- **Nothing reclaims a downgraded tenant's dedicated cluster** (§2.10).
- **`UsageAggregator` wakes every active tenant hourly** whether or not it did anything —
  unlike the outbox reconciler, which has a resident-tenants-only fast path.

**Unproven paths**

- **The shared→dedicated upgrade has never run on real AWS.** Exercised by synth and by
  unit tests against a fake control plane only.
- **A schedule has never _fired_ on real AWS.** Creating one is proven; waiting out an
  interval is not.
- **Agent throughput has never been load tested.** Bedrock was account-gated until the day
  of the load test, and every starter template opens with an agent step.
- **Many-tenant connection pressure is unmeasured.** Pools are per tenant, not per
  cluster, and the load test used two tenants.

**Workspaces, still open**

- **Deleting a workspace is not implemented**, and the foreign keys are `ON DELETE
RESTRICT` so a non-empty one cannot be removed by hand either. Deliberate until there
  is a considered answer for what happens to its collections.
- **There is no UI for creating a workspace, managing its members, or granting a share.**
  The API routes exist and are tested; `apps/web` can switch between workspaces and
  nothing more. Everything else is `curl` for now.
- **Criterion 35 has never run against real AWS.** See
  [`acceptance-results.md`](./acceptance-results.md).
- **Templates on AWS have never been installed into a non-default workspace.** The
  payload, the task and the state machine's failure handler all carry `workspaceKey`
  now, and the local path is covered by tests — but the Step Functions route has not been
  exercised since, and `States.Format('{}#{}', …)` in the failure handler is a second
  definition of the sort key that only a live run can prove agrees with
  `workspaceTemplateKey`.

**Product edges**

- **Capacity policy cannot be changed after creation** — it means modifying a live
  cluster's scaling configuration, which nothing implements.
- **Templates cannot be uninstalled.** Removing one would delete collections that may hold
  data, and there is no safe automatic answer.
- **There is one shared cluster and no placement logic.** Every shared tenant lands on
  `default`; `status: 'full'` is an operator stop sign nothing sets automatically.
- **`record.find` filters cannot reference earlier steps** — filter values are literals,
  so "find records related to what triggered this" is not expressible.
- **`apps/web` has no component or end-to-end tests.** Two defects that shipped were both
  caught by clicking the UI, not by any gate.
- **`pg_dump` must not be older than the Aurora server.** The provisioning image pins
  `postgresql17-client`; the engine version is discovered at runtime and can move ahead of
  it.

**Before real customers**

- TLS terminates at CloudFront; the ALB listens on plain HTTP. Add a domain and
  certificate, then move TLS to the ALB and restrict its security group to CloudFront's
  prefix list.
- ~~Cognito uses its built-in email sender, which is rate-limited and development-only.~~
  Closed: replaced by a `CustomEmailSender` trigger rendering from `email-templates` and
  sending through Resend (§2.16). **A Resend API key and a verified sending domain are
  still needed** — until the provider secret is filled in, the sender logs what it would
  have sent rather than sending it.
- The deployer policy can delete tenant databases — correct for a sandbox, not for an
  account holding customer data.
- The `dev` stage uses `DESTROY` removal policies. Any shared or production stage must use
  `RETAIN`.

---

## 6. Two mistakes worth not repeating

Both were caught, both were live defects, and both came from a correct comment whose
premise had quietly stopped being true.

### 6.1 A cached pool could not notice a moved tenant

`TenantConnectionManager.getPool` carried the comment _"the key must change if a tenant is
ever moved to a new cluster"_ — and the cache-validity check compared only the secret ARN.
Harmless while nothing could move a tenant. The upgrade path can, and it deliberately
keeps the _same_ secret while changing the host, which is exactly the case the comparison
could not see. A resident pool would have gone on serving the tenant from a database that
had been dropped.

### 6.2 A fixed application role was a cross-tenant defect waiting for a shared cluster

`TENANT_APP_ROLE = 'bmscore_app'` was justified by the comment _"each tenant already has
its own isolated cluster"_. PostgreSQL roles belong to the **cluster**, not the database,
so the second tenant provisioned onto a shared cluster would have reset the first
tenant's password — locking it out of its own data and leaving one role holding grants on
two tenants' databases.

The fix, `tenantAppRole(organisationId)`, is applied to **dedicated tenants too**. Doing
it only for shared tenants would have worked and would have left isolation depending on
which mode a tenant happened to be in — the kind of conditional correctness that survives
review and fails in production two years later.

The general lesson: **when a comment justifies a shortcut by naming a premise, that
premise is a tripwire.** Search for it when the architecture changes.

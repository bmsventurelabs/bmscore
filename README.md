# bmscore — Agentic Operations Platform

A multi-tenant SaaS for construction, property, mining, logistics and facilities
operations. This README covers what has been built and how to run it.

**Start here if you are going to change something:**
[`docs/decisions.md`](./docs/decisions.md) — the invariants, the decisions worth knowing
before overturning them, and the environment traps that each cost a failed deploy to
learn. [`docs/architecture.md`](./docs/architecture.md) describes how the pieces fit.

The original 4,000-line build specification is archived at
[`docs/archive/plan.md`](./docs/archive/plan.md). Code comments cite it as `plan.md §N`;
it is kept byte-identical so those citations still resolve. It is history rather than
instruction — where it and the code disagree, the code is right.

**Status: all six phases complete.** Phase 6 (hardening, load testing, observability,
backup and launch readiness) closed with the Required Final Acceptance Scenario driven
against the live `af-south-1` stack: **29 of `plan.md`'s 34 criteria driven in one run,
4 proven earlier by named scripts, 1 manual, none failed** — see
[`docs/acceptance-results.md`](./docs/acceptance-results.md).

What that run exercised end to end, on real AWS: a signup provisioning its own Aurora
cluster, a template installing into it, a work order triggering a workflow, a Bedrock
agent running against it, an approval parking the graph in Postgres, a human decision
resuming the same thread, and a second tenant on a different cluster unable to read any of
it — with all three services on the same task definition throughout, which is the check
behind "no application deployment".

The one manual criterion is "worker can restart": the runner drives it where
`ecs:UpdateService` is granted and prints the command where it is not.

**Subscription plans place a tenant on shared or dedicated infrastructure** — added
after Phase 5, outside the six-phase plan. Trial and low-cost tenants share one Aurora
cluster; paid tenants get their own, exactly as before. The shared placement path and
the free downgrade are verified locally; **the shared→dedicated upgrade has not run on
real AWS.** See `plan.md` Appendix F and the deviations table.

**Phase 3 runs on Amazon Bedrock, not OpenRouter** — `plan.md` §23 named OpenRouter; the
reasoning for the change is in the deviations table below and in `plan.md` Appendix C.
One consequence is worth stating up front: it needs **no NAT Gateway for anything the
platform's own tiers do** — Bedrock, S3, DynamoDB, Secrets Manager and the rest are all
reached through VPC endpoints. Stage 14 added exactly one NAT gateway, serving one small
stateless service (`apps/egress`) that talks to third-party APIs and can reach no tenant
data at all; see `docs/decisions.md` §2.27 and §2.28. Every other task still has no outbound
internet route.

## Architecture

Shared stateless application plane, siloed tenant data plane (`plan.md` §1–§2):

```
CloudFront → ALB → ┌─ SvelteKit web (Fargate)
                   └─ Fastify API  (Fargate) ─┐
                      Worker       (Fargate) ─┤
                                              ▼
                                        TenantRuntime
                                              │
                                     Tenant Registry (DynamoDB)
                                              │
                            ┌─────────────────┼─────────────────┐
                       Tenant A            Tenant B          Tenant C
                    Aurora + bucket     Aurora + bucket   Aurora + bucket
```

**One organisation = one isolated PostgreSQL database and role, plus one S3 bucket.**
Everything else — VPC, compute, auth, control plane — is shared. Tenancy is resolved
per request by `getTenantRuntime`, never by routing or by separate deployments.

Whether that database gets an **Aurora cluster to itself** is a plan decision:

```
dedicated   one organisation, one Aurora cluster       pro, enterprise
shared      many organisations, one Aurora cluster     trial, free, starter
            — still one database + one role each, and
              still one S3 bucket each
```

`plan.md` §2 made dedicated the only option; the shared mode was added so a trial or
low-cost tenant does not have to carry a cluster of its own. What isolation _means_ is
identical in both — a role that can reach exactly one database — which is why
`pnpm verify:isolation` is the same 17 checks either way. See `plan.md` Appendix F.

## Repository layout

```
apps/
  web/                 SvelteKit (adapter-node), backend-for-frontend for Cognito
  api/                 Fastify API
  worker/              SQS consumer: workflows, waits, approvals, outbox recovery, usage
  provisioning-task/   One-shot Fargate tasks: tenant DB role + migrations, template
                       install, shared→dedicated migration
packages/
  shared/              Errors, logging, ids, deterministic AWS resource naming, retry
  control-plane/       DynamoDB repositories (organisations, memberships, registry, jobs,
                       shared clusters), the plan catalog and plan transitions
  tenant-runtime/      getTenantRuntime — the single tenant-resolution chokepoint
  tenant-db/           TenantConnectionManager, credentials cache, tenant migrations
  auth/                Cognito JWT verification, roles, local dev JWT shim
  records/             SchemaManager, RecordEngine, IndexManager (Phase 2)
  agents/              ModelFactory, AgentFactory, ToolRegistry, permissions (Phase 3)
  files/               S3 tenant storage, presigned uploads
  events/              Transactional outbox, SQS publisher, reconciler, usage aggregator
  workflows/           WorkflowCompiler, WorkflowRunner, approvals (Phase 4)
  templates/           Starter templates + TemplateInstaller (Phase 5)
infra/cdk/             AWS CDK v2 — seven stacks per plan.md §52
scripts/               Local seeding, tenant teardown, infra up/down, shared-cluster
                       bootstrap, plan changes
```

## Local development

Requires Docker, Node 24+ and pnpm 10+.

```bash
pnpm install
pnpm dev:up            # Postgres + DynamoDB Local + ElasticMQ (SQS)
pnpm dev:seed-tenant   # creates fixture orgs, tenant DBs, runs migrations, prints tokens
```

The seeder prints environment variables and two bearer tokens. Put the variables in
`apps/api/.env` (see `.env.example`), then:

```bash
pnpm --filter @bmscore/api dev
pnpm --filter @bmscore/web dev
pnpm --filter @bmscore/worker dev   # required for workflows to run
```

Without the worker, records still save and workflows still publish — but nothing
consumes the queue, so no workflow ever starts.

> **Changing a package while a dev app is running?** Rebuild and restart it.
> `tsx watch` reloads on `apps/*/src` changes only, and apps import workspace packages
> from their built `dist/` — so an edit to `packages/*/src` is invisible to a running
> app until `pnpm exec tsc -b` and a restart. Tests are unaffected; vitest resolves the
> source directly.

Local mode substitutes exactly four things: DynamoDB Local for DynamoDB, ElasticMQ for
SQS, Docker Postgres for the per-tenant Aurora clusters, and a locally-signed JWT for a
Cognito token. Every other code path — membership checks, tenant resolution, connection
pooling, migrations — is the production one. Step Functions and Aurora creation are
not emulated; `dev:seed-tenant` does that work directly, which is why creating an
organisation on a **dedicated** plan locally leaves its tenant in `provisioning`.

An organisation on a **shared** plan does reach `active` locally, because it needs no
cluster built — see "Trying a shared tenant locally" below.

## Deploying to AWS

```bash
pnpm infra:up          # cdk deploy --all
```

Requires a bootstrapped account (`cdk bootstrap aws://<account>/af-south-1`) and
credentials with sufficient IAM permissions — see
[`infra/iam/README.md`](./infra/iam/README.md), which covers exactly what the
deploying principal needs and why. The CloudFront URL is printed in the
`bmscore-<stage>-shared-compute` outputs.

### Taking it down (and bringing it back)

```bash
pnpm infra:down --dry-run   # show what would be deleted
pnpm infra:down             # tenant resources first, then all stacks
```

`cdk destroy` alone is **not** sufficient. Tenant Aurora clusters, buckets and secrets
are created at runtime by the Step Functions workflow, so CloudFormation does not know
about them — destroying the stacks first would leave them running and billing.
`infra:down` deletes those first (matched by stage prefix _and_
`bmscore:managed-by=tenant-provisioning` tag), then destroys the stacks.

The `dev` stage deploys with `DESTROY` removal policies, so a down/up cycle starts from
an empty control plane. Organisations and tenants from the previous cycle are gone by
design — that is the trade for being able to stop paying whenever development pauses.
Any other stage uses `RETAIN` and enables deletion protection.

### What costs money while it is up

ALB (hourly + LCU), CloudFront (per request), three Fargate services, one Aurora
Serverless v2 cluster **per organisation on a dedicated plan**, and one more shared by
every organisation on a shared plan (that one exists whether or not any tenant is on it,
which is the trade for trial signups being nearly free). There is deliberately **no NAT
Gateway** —
ten VPC interface endpoints cover ECR (×2), Secrets Manager, CloudWatch Logs, Step
Functions, RDS, SQS, Cognito, Bedrock Runtime and EventBridge Scheduler, and gateway
endpoints cover S3 and DynamoDB. Phase 3 chose Bedrock partly to keep it that way
(see the deviations table), and Phase 4's queue and scheduler both have endpoints —
so **nothing in the platform needs outbound internet.** Phase 4 also adds SQS
(per-request, negligible) and one EventBridge schedule per scheduled trigger; Phase 5
adds one DynamoDB table and a second Step Functions state machine that runs only while
a template is being installed.

## Verification

```bash
pnpm typecheck && pnpm lint && pnpm test
pnpm infra:synth
```

`pnpm test` needs the local Postgres from `pnpm dev:up`: the `@bmscore/records` and
`@bmscore/files` suites run real DDL against a throwaway database per test file. That
is deliberate — SchemaManager's whole job is emitting DDL, and a mocked pool would only
prove the generated string matched the one we expected, not that PostgreSQL accepts it.

With the local stack running, verify tenant isolation against a live API:

```bash
pnpm --filter @bmscore/api dev
```

```bash
pnpm verify:isolation
```

This drives real HTTP against two fixture tenants in two separate Postgres databases
and asserts that neither can reach the other. Against a deployed environment, point it
at the distribution and supply two real Cognito sessions:

```bash
BMSCORE_API_URL=https://<distribution> BMSCORE_TOKEN_A=... BMSCORE_ORG_A=... BMSCORE_TOKEN_B=... BMSCORE_ORG_B=... pnpm verify:isolation
```

The acceptance tests in `apps/api/test/acceptance.test.ts` encode Phase 1's criteria,
including the launch-blocking isolation rule that Organisation A cannot be reached by a
member of Organisation B through any route.

### The full acceptance scenario

`plan.md`'s 34 numbered criteria, driven against a deployed stack:

```bash
BMSCORE_API_URL=https://<distribution> pnpm acceptance
```

It creates two fixture tenants with different capacity policies, installs a template,
drives a work order through an agent, an approval interrupt and a resume, then creates a
collection, an agent, a workflow and a schedule — and marks each criterion **pass**
(driven this run), **prior** (proven earlier by a named script) or **manual** (needs a
human, with the command printed). It never claims a criterion it did not exercise.

Criterion 25, "all work without application deployment", is checked rather than asserted:
the ECS deployment ids are captured before and after everything above and compared.

## Load testing

`docs/load-test-results.md` has the full results. The short version:

**The database was never the bottleneck. One API task's CPU was, and there was only one
of it.** A single 0.5 vCPU task served ~120 req/s at p95 42 ms and bent at ~218 req/s;
Aurora peaked at 5 ACU of a 16 ACU ceiling with commit latency flat at 0.78 ms. Zero 5xx
across 120,536 requests.

What changed as a result was availability, not capacity: every service now runs a minimum
of two tasks with target-tracking autoscaling. The API scales on request count and CPU;
the worker scales on **queue backlog**, because a worker blocked on a long poll looks
exactly like an idle one and a CPU-targeted policy would never fire.

To reproduce:

```bash
pnpm fixtures:live
```

```bash
k6 run load-test/k6/records-crud.js
```

```bash
pnpm loadtest:metrics --minutes 20
```

## Observability

Two dashboards and sixteen alarms, deployed by the `observability` stack:

```bash
pnpm infra:up
```

- **`bmscore-<stage>-platform`** — the front door, the async spine, then the databases,
  in that order because that is the order the measurements said to look in.
- **`bmscore-<stage>-tenants`** — one series per Aurora cluster, discovered by name
  prefix at render time, so a tenant provisioned five minutes ago appears without anyone
  editing a dashboard.

Every alarm threshold traces to a measurement in `docs/load-test-results.md`, and the two
that do not are labelled watch levels rather than dressed up as limits. Alarms publish to
the `bmscore-<stage>-alarms` SNS topic; subscribe an address at deploy time:

```bash
pnpm --filter @bmscore/infra-cdk deploy -- --all -c stage=dev -c alarmEmail=ops@example.com
```

Two CloudWatch constraints worth knowing before editing that stack, both found by
deploying: **alarms cannot use `SEARCH` expressions at all** (dashboards can), and a
**quoted** search term is an exact match rather than a prefix — the wrong one silently
returns nothing.

## Restoring a tenant

Full procedure in [`docs/runbooks/aurora-tenant-restore.md`](./docs/runbooks/aurora-tenant-restore.md).
Recovery window is **14 days**, to any point in time within it, for records _and_ files.

```bash
BMSCORE_STAGE=prod pnpm tenant:restore <organisationId> status
```

```bash
BMSCORE_STAGE=prod pnpm tenant:restore <organisationId> restore --to 2026-08-25T09:15:00Z
```

Aurora PostgreSQL has no Backtrack, so a restore always creates a **new** cluster and
points the tenant at it — which is what makes every step reversible: the source cluster is
untouched, and `rollback` is one DynamoDB attribute. Drilled end to end on live AWS in
9 minutes; a record written before the restore point came back and one written after it
did not.

Shared-cluster tenants cannot be restored this way and the command refuses: a
point-in-time restore rewinds the whole cluster, which would roll back their neighbours.

## Operational troubleshooting

[`docs/runbooks/operational-troubleshooting.md`](./docs/runbooks/operational-troubleshooting.md)
covers a stalled queue, a filling DLQ, a stuck provisioning execution, slow requests, a
tenant whose database refuses connections, a full shared cluster, failing agent steps, a
throttling control-plane table, and the bill. Each section separates causes that look
identical from outside but need opposite responses.

## Material deviations from plan.md

Recorded per `plan.md` line 213.

| Deviation                                                                                    | Reason                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript pinned to 5.9.3, not the current `latest` (7.x)                                   | `typescript-eslint` declares a peer range of `>=4.8.4 <6.1.0`. Adopting TypeScript 7 would silently disable type-aware linting across the workspace. Revisit when `typescript-eslint` supports it.                                                                                                                                                                                                                                                                                                                                                                                                        |
| Cognito uses `USER_PASSWORD_AUTH`, not SRP                                                   | The SvelteKit server is a backend-for-frontend; the browser never contacts Cognito. Tokens live in httpOnly cookies rather than `localStorage`, so the password is only ever sent over TLS to our own server and no token is reachable from client-side JavaScript.                                                                                                                                                                                                                                                                                                                                       |
| A fourth app, `apps/provisioning-task`, beyond `plan.md` §3's `web`/`api`/`worker`           | The one-shot migration runner needs RDS master-secret and secret-creation permissions the long-lived worker must not hold. Separate image, separate task role, smaller blast radius.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ECS cluster and security groups live in the Network stack                                    | `TenantProvisioning` and `SharedCompute` both need them. Owning them at the network layer is what keeps the CDK stack dependency graph acyclic.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `apps/web` is excluded from the root `tsc -b` project graph                                  | SvelteKit generates its own `tsconfig`; it is typechecked with `svelte-check` instead.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **Phase 6** — Capacity policy ACU ceilings were load tested and deliberately **not** changed | `plan.md` line 455 forbids inventing ACU numbers before load testing. The testing happened (Stage B) and found the ceilings were never approached: a `standard` cluster peaked at 5 ACU of 16 under 200 concurrent virtual users, with commit latency flat at 0.78 ms. Raising a limit nothing reached would be inventing numbers by a different route. One floor did move — `enterprise` dropped from 2 ACU to 0.5, because a floor that cannot pause billed ~$47/week to sit idle and bought nothing measurable. See `docs/load-test-results.md`.                                                       |
| Aurora engine version is discovered at provisioning time, not pinned                         | `DescribeOrderableDBInstanceOptions` returned **18.4** as the newest `db.serverless`-capable version in `af-south-1`. Any version hard-coded when the stack was written would already have been wrong.                                                                                                                                                                                                                                                                                                                                                                                                    |
| The Amazon RDS CA bundle is committed at `packages/tenant-db/certs/`                         | Aurora is signed by a regional RDS root CA absent from Node's trust store, and the tasks run in isolated subnets with no route to download it at runtime. Committing it keeps the build hermetic and keeps `rejectUnauthorized: true`. Refresh from `https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem`.                                                                                                                                                                                                                                                                                  |
| The web tier reaches the API over Cloud Map private DNS                                      | It cannot use the ALB — that is internet-facing and the tasks have no egress — and `localhost` is the web task itself under `awsvpc` networking.                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Cognito uses its built-in email sender                                                       | Sufficient for development; it is rate-limited and not intended for production volume. Wire SES before real user traffic.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ALB listens on HTTP:80, TLS terminates at CloudFront                                         | No custom domain or ACM certificate is configured yet. Add both, then move TLS to the ALB and restrict its security group to CloudFront's managed prefix list.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **Phase 2** — Tailwind CSS v4 and shadcn-svelte added to `apps/web`                          | `plan.md` §4 names only "SvelteKit + TypeScript". The Data UI needs a grid, drawer, dialogs and comboboxes; hand-rolling them was the alternative. Installed with the `bxaH3ul6` preset, theme defaults to the system preference via `mode-watcher`. Phase 1's bespoke `app.css` palette was replaced rather than kept alongside — both systems define `--muted` and `--accent` with different meanings.                                                                                                                                                                                                  |
| **Phase 2** — DDL identifiers are quoted by `quoteIdent`, not `format('%I')`                 | `@bmscore/tenant-db`'s `executeFormatted` costs a round trip per statement and cannot be used for `SELECT`s that return rows, so record CRUD could not share it. Every identifier is machine-generated from a bigint sequence and re-validated against `^[a-z][a-z0-9_]*$` immediately before it reaches SQL. One mechanism, tested against hostile names in `packages/records/src/identifiers.test.ts`.                                                                                                                                                                                                  |
| **Phase 2** — Relationships are many-to-many, one junction table per field                   | `plan.md` §14 does not fix the cardinality. Real tenants link many machines to many technicians, so a single FK column would have needed replacing later.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **Phase 2** — Field types cannot be changed after creation                                   | `plan.md` §14 lines 683-688 explicitly permit refusing unsafe type changes rather than guessing a conversion. Delete and recreate the field instead.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **Phase 2** — `is_required` is enforced in the application, not with `NOT NULL`              | A required field added to an already-populated collection cannot be `NOT NULL` without a backfill value there is no way to invent. Enforcing it in one place beats behaviour that depends on when the field happened to be created.                                                                                                                                                                                                                                                                                                                                                                       |
| **Phase 2** — File fields are written only through the files API                             | `RecordEngine` refuses them. The S3 object lifecycle (presign → PUT → confirm) has to own attachment, or there would be two paths to the same state and nowhere to reconcile the bytes.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **Phase 2** — Record listing is `POST .../records/query`, not `GET` with query params        | Filters are a nested structure and Fastify's querystring parser does not decode bracket syntax; encoding them into a URL would mean inventing a mini-format and its parser. The call would not have been cacheable either way.                                                                                                                                                                                                                                                                                                                                                                            |
| **Phase 3** — Amazon Bedrock replaces OpenRouter as the AI provider                          | `plan.md` §23 names OpenRouter as the only MVP provider. Bedrock is reached over a VPC interface endpoint, so it needs **no NAT Gateway** (~$32/mo/AZ) and preserves the agent tier's zero-egress property — still true after Stage 14, which gave a route out to `apps/egress` alone and to nothing that runs a model; requests are SigV4-signed by the task role, so `OPENROUTER_API_KEY` disappears entirely. Cost is billed with the rest of AWS. The loss is model breadth — the allowlist is Anthropic-only, which is what `af-south-1` offers. See `plan.md` C1.                                   |
| **Phase 3** — The model allowlist uses `global.*` inference profiles, not model ids          | Every Anthropic model in `af-south-1` is `INFERENCE_PROFILE`-only; there is no `ON_DEMAND` form to invoke. AWS's published region-compatibility table lists one model for this region and is **wrong** — the API returns ten. See `plan.md` C2.                                                                                                                                                                                                                                                                                                                                                           |
| **Phase 3** — The LangGraph checkpointer is constructed from the tenant's existing pool      | `PostgresSaver.fromConnString` would open a second, unmanaged pool per tenant, outside every limit `plan.md` §11 establishes. The `constructor(pool, …)` overload reuses `TenantConnectionManager`'s bounded pool, so checkpoint traffic obeys the same eviction and drain rules as everything else.                                                                                                                                                                                                                                                                                                      |
| **Phase 3** — Editing an agent writes a draft; only publishing changes what runs             | `plan.md` §25 versions agents without saying what an edit does. Mutating the published version in place would change a live agent's behaviour the moment someone typed into a form, and would make the Publish button meaningless.                                                                                                                                                                                                                                                                                                                                                                        |
| **Phase 3** — `ToolRegistry` ships six record tools; no delete, no workflow tools            | `plan.md` §28 lists exactly six record tools and no delete, which is followed literally — `can_delete` is honoured by the permission model but no tool consumes it. The workflow and approval tools it also lists need `WorkflowCompiler`, which is Phase 4.                                                                                                                                                                                                                                                                                                                                              |
| **Phase 4** — `WorkflowRunner` inspects for interrupts rather than catching them             | `@langchain/langgraph` documents `interrupt()` as propagating a `GraphInterrupt`, and exports `isGraphInterrupt`. Probed against 1.4.12, `invoke()`/`stream()` **return normally**, exposing pending interrupts as `__interrupt__` on the result and `getState().next`. A catch-based implementation would have marked every parked run `succeeded`. See `plan.md` D2.                                                                                                                                                                                                                                    |
| **Phase 4** — Workflows are built on `StateGraph`, not `createAgent`                         | `createAgent` is a model-and-tools harness; most workflow steps are not model calls. A workflow needs a general graph of typed nodes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **Phase 4** — Approvals resume in the worker, never in the API request                       | `plan.md` §47 says the action resumes the thread but not where. An API task exiting between recording the decision and resuming would strand an approved run with nothing to retry it; the queue makes retry SQS's job and "worker may restart" a property rather than a hope.                                                                                                                                                                                                                                                                                                                            |
| **Phase 4** — Agents get `core.agent_workflow_permissions`, a second grant axis              | `plan.md` §28 requires every tool call to verify a permission, but `startWorkflow` has no collection to check. A workflow writes wherever its own steps reach, so gating only on "the workflow is enabled" would let a read-only agent launder a write by starting a workflow. `request_approval` is a config flag instead — it creates nothing and escalates nothing.                                                                                                                                                                                                                                    |
| **Phase 4** — The EventBridge Scheduler VPC endpoint is constructed by name                  | `aws-cdk-lib@2.266.0` has no `InterfaceVpcEndpointAwsService.SCHEDULER`, though `describe-vpc-endpoint-services` confirms `com.amazonaws.af-south-1.scheduler` in all three AZs. `new ec2.InterfaceVpcEndpointAwsService('scheduler')` until a later CDK adds the constant. Without it the API has no route to `CreateSchedule`: the API runs in the isolated subnets, which have no NAT route (the one NAT added in Stage 14 serves `apps/egress` only).                                                                                                                                                 |
| **Phase 4** — ElasticMQ joins `docker-compose` as the local SQS                              | `plan.md` §53 asks for one dev strategy. This follows the DynamoDB Local precedent: real SDK, real FIFO queues with message groups and deduplication, only `SQS_ENDPOINT` differs, and **no local branch in application code**. An in-process shortcut would have left visibility timeouts, redelivery, ordering and the DLQ untested until deployment.                                                                                                                                                                                                                                                   |
| **Phase 5** — Templates install on demand, not during tenant provisioning                    | `plan.md` §9 line 401 installs a template inside provisioning, so the choice is made once at organisation creation. Templates instead install into an already-active tenant from a catalog screen, so an owner can install later, install more than one, or install none — and a failed install no longer fails tenant creation. This is also the mechanism tenant-authored templates would use. Organisation creation is completely unchanged. It is **not** a marketplace in §55's sense: no third-party publishing, no plugin runtime — the catalog is three code-defined templates. See `plan.md` E1. |
| **Phase 5** — `TemplateInstaller` checks before it creates, at every step                    | None of the underlying services are upsert-shaped: `createCollection`/`addField` allocate a _fresh_ key from `uniqueKey(slugify(name), taken)`, so a retried install would produce `work_orders_2` rather than converging. Installing over an existing schema therefore reuses collections by display name and only **adds** missing fields — a field the tenant added is left alone, and nothing is retyped or dropped. See `plan.md` E3.                                                                                                                                                                |
| **Phase 5** — Usage is recomputed per sweep rather than incremented                          | `UsageAggregator` re-reads the whole of today from the tenant's tables and overwrites the daily row. An incremental counter would need a durable watermark, and a wrong watermark yields a number nobody can audit. `input_tokens`/`output_tokens` were added to the schema because `core.agent_runs` already captures them; §49's `record reads` and `API requests` were not, because no source table exists for either.                                                                                                                                                                                 |
| **Phase 4** — FIFO message groups are scoped to tenant + record                              | `plan.md` §21 asks for this to be validated rather than assumed. Ordering matters only within one record's history: wait evaluation reads the record's latest state and trigger matching treats different records independently. Grouping per tenant would serialise unrelated records for no correctness gain. See `plan.md` D1.                                                                                                                                                                                                                                                                         |
| **Shared plans** — one organisation is no longer always one Aurora cluster                   | `plan.md` §2 states "1 organisation = 1 isolated Aurora PostgreSQL cluster" with no exception. A trial or low-cost tenant cannot carry a cluster of its own, so `infra_mode: 'shared'` puts its database and role inside a cluster other tenants also use. The isolation model is unchanged — a tenant is still a database plus a role that can reach only that database, which is what `verify:isolation` actually asserts — and `dedicated` is still the default and is untouched. See `plan.md` F1.                                                                                                    |
| **Shared plans** — the tenant application role is derived, no longer a fixed name            | `TENANT_APP_ROLE = 'bmscore_app'` was safe only because every tenant owned its own cluster. Postgres roles are cluster-wide, so on a shared cluster the second tenant's provisioning would find the role already present and reset its password — locking the first tenant out of its own database. `tenantAppRole(organisationId)` replaces it for **both** modes, so isolation never depends on which mode a tenant happens to be in. See `plan.md` F2.                                                                                                                                                 |
| **Shared plans** — the shared cluster is bootstrapped by a script, not CDK or a workflow     | `plan.md` line 2034 requires _tenant_ infrastructure to be created at runtime, because tenants come and go and must never need a deploy. A shared cluster is the opposite: created once, outliving every tenant on it. Nor CDK — `cdk destroy` would take it and every trial tenant's data with it. `pnpm shared-cluster:up` creates it, tagged `bmscore:managed-by=shared-cluster-bootstrap` so `infra:down` does not match it. See `plan.md` F3.                                                                                                                                                        |
| **Shared plans** — a lapsed payer keeps its dedicated cluster                                | `downgradeToFree` changes `plan_key`/`plan_status` and deliberately touches no infrastructure, so a non-payer keeps costing what they cost. A failed payment is more often an expired card than a decision to leave, and moving data on that signal risks an outage for someone about to pay. `plan_status: 'downgraded'` makes these tenants findable, so reclaiming one is a deliberate operator action against a known list. See `plan.md` F5.                                                                                                                                                         |
| **Shared plans** — plan changes are operator-triggered, not webhook-driven                   | There is still no payment provider (`plan.md` line 2128 keeps billing out of scope) and no cross-organisation admin identity — the three roles are all scoped to one organisation. `pnpm plan:change` calls the same `upgradeToDedicated`/`downgradeToFree` functions a billing webhook would later call, so adding one changes neither of them. See `plan.md` F6.                                                                                                                                                                                                                                        |
| **Shared plans** — `TenantConnectionManager` invalidates on endpoint as well as secret       | Its own comment already required that "the key must change if a tenant is ever moved to a new cluster", but the cache check only compared the secret ARN — and an upgrade keeps the _same_ secret, changing only the host. A moved tenant would have kept being served from its old database. Latent until something could actually move a tenant; the upgrade path is that something. See `plan.md` F4.                                                                                                                                                                                                  |

## Phase 1 scope notes

- The tenant `core` schema is created in full by `0001_core_schema.sql`, but its tables
  are unused until Phases 2–4. `plan.md` requires the schema; the logic comes later.
- The `langgraph` schema is created as an empty namespace only. `plan.md` line 588
  forbids hand-writing LangGraph's internal schema — its official checkpointer creates
  its own tables in Phase 3.
- Starter-template installation is a no-op pass state in the provisioning workflow
  (Phase 5).
- `tenant_usage_daily` exists as a table with a read-only repository; metering writes
  are Phase 5.

## Phase 2 scope notes

- Two migrations amend Phase 1's `core` schema: `0002` adds `file_objects.field_id`
  (without it a collection with two file fields cannot tell their values apart), and
  `0003` brings `managed_indexes` in line with `plan.md` §18 by adding `field_id`,
  `reason` and `status`.
- IndexManager creates **deterministic** indexes only — unique fields, and the reverse
  direction of each relationship. The usage-driven indexing in `plan.md` §18 lines
  804-810 waits for Phase 4, when workflow conditions exist to observe.
- The filter UI exposes one filter at a time. The API accepts the general
  `filters[] + match` form; a boolean builder is more UI than the MVP needs.
- Pagination is forward-only. A keyset cursor names "everything after this row", so
  there is no backwards cursor to hold; the grid offers "First page" instead.
- Deleting a collection or field leaves any S3 objects its file rows pointed at in the
  bucket. There is no storage reclamation sweep in the MVP.
- `apps/web` has unit tests for the form/query logic in `src/lib/field-form.ts`.
  Component and end-to-end tests need jsdom or a browser driver, neither of which is
  set up in this repo yet.

## Phase 3 scope notes

- Migration `0004` amends the agent tables `0001` created ahead of the feature: it adds
  `status`, `agent_type` and `published_version_id` per `plan.md` §25, renames
  `system_prompt` to `instructions` (line 1081), and creates `core.agent_runs` for the
  per-run usage capture §24 requires. Same pattern as Phase 2's `0003`.
- The `langgraph` schema's tables are created by the **official checkpointer's**
  `setup()`, never by SQL in this repository (`plan.md` line 588). It runs in both
  tenant-creation paths — `apps/provisioning-task` for AWS and `scripts/dev-seed-tenant.ts`
  for local development, which bypasses provisioning entirely.
- Agent runs execute **in the API process** and stream over SSE. Phase 4 moves workflow-
  driven runs to the worker, where SQS provides durability an HTTP request cannot.
- `plan.md` §38's `TenantExecutionPolicy` is not implemented — there is no per-tenant cap
  on concurrent agent runs yet. §38 permits this for MVP.
- `core.agent_runs.cost_usd` is never written. Bedrock does not return per-request
  pricing, so populating it needs a rate table.
- The Agent Test screen shows tool activity ("Searching Work Orders") and the reply. It
  never shows chain-of-thought (`plan.md` line 1785) — the API emits no event carrying
  it, so there is no channel for it to leak through.

### Which models can this account actually run?

```bash
pnpm bedrock:check
```

Bedrock gates models per account in ways **no discovery API reports** — an entitlement
and, for Anthropic models, a one-time use-case form — and `list-foundation-models`
returns gated models identically to usable ones. This probes each catalogue model with a
one-token request and prints the `BEDROCK_ALLOWED_MODELS` value for the account:

```text
  📝 needs the Anthropic use case form   claude-haiku-4-5
  ⛔ not enabled for this account         claude-opus-5
  ✅ available                            claude-sonnet-4-6
```

The catalogue in `packages/agents/src/models.ts` is what the _platform_ supports; this is
what an _account_ has. Set `BEDROCK_ALLOWED_MODELS` (or the `bedrockAllowedModels` CDK
context key) so the model picker only offers what will work.

Both console gates are fixed under **Bedrock → Model access**, not in this repository.

### Local development needs real AWS credentials

`pnpm dev:seed-tenant` prints `AWS_ACCESS_KEY_ID=local` for DynamoDB Local. **Omit those
two lines** — Bedrock will not accept them, and DynamoDB Local ignores credentials
entirely, so your real profile serves both. You also need `bedrock:InvokeModel`; see
[`infra/iam/README.md`](./infra/iam/README.md), which covers the three ARNs a global
inference profile requires.

Note that `apps/api` has no dotenv loader despite the instructions above implying one —
export the variables into your shell (`set -a; . ./apps/api/.env; set +a`).

## Phase 4 scope notes

Events, workflows, runs and approvals. `plan.md` Appendix D is the full record.

- **The worker is required for anything to run.** Records save and workflows publish
  without it, but nothing consumes the queue, so no workflow ever starts. Run
  `pnpm --filter @bmscore/worker dev` alongside the API.
- **`agent.run` has never run against a live model.** Bedrock is gated on this account
  by a _fourth_ mechanism beyond the three in `plan.md` C9 — an AWS Marketplace
  subscription permission (`aws-marketplace:ViewSubscriptions`), which arrives as an
  `AccessDeniedException` that looks like an IAM problem but is not fixed by the Bedrock
  policy. The step is covered by tests against a stub runner; the acceptance scenario ran
  with a condition step in its place.
- **`record.find` filters cannot reference earlier steps.** Filter values are literals,
  so "find records related to what triggered this" is not expressible yet.
  `record.update` does take a `$ref` for its record id, which covers the common case.
- ~~The scheduled trigger path has not run on real AWS.~~ **Closed in Phase 6.**
  Acceptance criterion 24 created a schedule trigger through the API against the live
  stack, which called `CreateSchedule` over the Scheduler VPC endpoint and landed the
  schedule in the `bmscore-<stage>-workflows` group. What is still unproven is a schedule
  _firing_ — that needs waiting out an interval, which the acceptance run does not.
- **Queue and reconciler numbers were load tested and left alone** — DLQ
  `maxReceiveCount: 5`, a 5 minute visibility timeout, 45 second and 20 minute reconciler
  sweeps. At 60 workflow events a minute the queue never held a message: nothing reached a
  second delivery, let alone a fifth. Measured event-to-terminal time was a p95 of 2.6 s
  against a five-minute timeout. There is no measured basis for moving any of them, and
  the number that would justify revisiting the DLQ threshold — a real redelivery rate
  under load — needs failure injected _during_ a run, which has not been done.
- **`TenantExecutionPolicy` (§38) is still not implemented,** and Phase 4 made the gap
  larger — the worker now runs agents and workflows for any tenant with no concurrency
  cap.
- **Nothing prunes LangGraph checkpoints or orphaned S3 objects.** The worker now has a
  job runner; both sweeps still need writing.

### Watching a workflow run locally

```bash
pnpm dev:up && pnpm dev:seed-tenant
pnpm --filter @bmscore/api dev
pnpm --filter @bmscore/worker dev
pnpm --filter @bmscore/web dev
```

Create a collection under **Data**, then a workflow under **Workflows** with a
`record.created` trigger on it. Publish it, create a record, and the run appears under
**Runs**. A workflow containing an approval step parks there until someone decides it in
**Approvals** — the worker may be restarted while it waits, and the run resumes on the
same thread when it comes back.

## Phase 5 scope notes

Starter templates and the operations layer. `plan.md` Appendix E is the full record.

- **Templates install after provisioning, not during it.** A new organisation starts
  empty; an owner or admin installs a template from **Settings → Browse templates**.
  See the deviations table above for why, and `plan.md` E1.
- **No new migration.** `core.views` and `core.agent_workflow_permissions` were created
  by migrations `0001` and `0005` with nothing ever writing to them. Phase 5 adds the
  two writers — `SchemaManager.createDefaultView` and
  `AgentService.setWorkflowPermissions` — as ordinary public methods rather than
  installer-private SQL, because the gap was the same for every other caller.
- **Installing over an existing schema is additive.** Collections are matched by display
  name and only missing fields are added; a field the tenant added is untouched, and
  nothing is retyped or deleted. Installing the same template twice converges — proven
  in `packages/templates/test/template-installer.test.ts`.
- **Templates cannot be uninstalled.** Removing one would mean deleting collections that
  may hold data, and there is no safe automatic answer.
- **Capacity policy is chosen at organisation creation and cannot be changed after.**
  Changing it means altering a live Aurora cluster's scaling configuration; nothing
  implements that yet. The ACU ranges themselves are no longer placeholders — Stage B
  measured them and left the ceilings where they were, lowering only the `enterprise`
  floor. See `docs/load-test-results.md`.
- **Usage is swept hourly, and still has no fast path.** Every sweep connects to every
  active tenant, so it wakes paused Aurora clusters whether or not they did anything —
  unlike `OutboxReconciler`, which has a resident-tenants-only tier. The cost is real and
  the fix is known; Stage B measured throughput rather than idle cost, so this survived
  Phase 6 unmeasured.
- **`agent.run` has now run against a live model, but has never been load tested.** The
  Bedrock account gates were cleared during Phase 6 and four Anthropic models answer.
  Agent _throughput_ remains the largest unmeasured thing in the platform: Bedrock was
  gated until the day of the Stage B run, so no agent load test exists. The
  `bedrock-quota-pressure` and `bedrock-throttled` alarms are there because of it.
- ~~The template-install state machine has not run on real AWS.~~ **Closed in Phase 6.**
  Acceptance criterion 5 installed the Maintenance template into a live tenant through the
  state machine (`mode: remote`), which ran the ECS task override, used its IAM grants and
  read the registry. The six collections it created are criterion 6's evidence.

### Installing a template locally

```bash
pnpm dev:up && pnpm dev:seed-tenant
pnpm --filter @bmscore/api dev
pnpm --filter @bmscore/worker dev
pnpm --filter @bmscore/web dev
```

Open **Settings → Browse templates** and install Maintenance. Its collections appear
under **Data** with no redeployment, its agent under **Agents**, and its workflow under
**Workflows** with a `record.created` trigger already attached. Create a Work Order and
the run appears under **Runs**, parking in **Approvals** when the triage step returns
`Critical`.

Locally there is no Step Functions, so the install runs in-process inside the request
and returns `{"mode": "local"}`; on AWS it returns `{"mode": "remote"}` and the catalog
polls until the execution finishes.

## Subscription plans and shared clusters

Added after Phase 5, outside the six-phase build plan. `plan.md` Appendix F is the full
record. Billing itself is still out of scope (`plan.md` line 2128) — a plan here decides
**placement**, not price.

| Plan       | Infrastructure | Notes                     |
| ---------- | -------------- | ------------------------- |
| trial      | shared         | 14 days, not enforced yet |
| free       | shared         | downgrade target          |
| starter    | shared         |                           |
| pro        | dedicated      | the default               |
| enterprise | dedicated      |                           |

The catalog is `packages/control-plane/src/plans.ts` — one editable table, the same shape
`infra/cdk/lib/capacity-policies.ts` uses for ACU ranges.

- **A shared tenant is isolated exactly like a dedicated one.** It gets its own database
  and its own login role, and `REVOKE ALL ON DATABASE … FROM PUBLIC` is what stops every
  other role on the cluster reaching it. That revoke was always there; it only became
  load-bearing when a cluster could hold two tenants.
- **The tenant role name is derived per organisation** (`tenantAppRole`). A fixed name on
  a shared cluster would let the second tenant's provisioning reset the first tenant's
  password. Derived for dedicated tenants too, so there is one mechanism.
- **The default plan is `pro`, a dedicated plan.** Every caller predating plans — the
  acceptance tests, `dev:seed-tenant`, a client posting only `{name}` — keeps creating
  exactly the tenant it used to.
- **Capacity policy still cannot be changed after creation** (carried from Phase 5), and
  for a shared tenant it sizes nothing at all: the shared cluster's capacity belongs to
  the cluster.

### Bootstrapping the shared cluster

```bash
BMSCORE_STAGE=dev pnpm shared-cluster:up --dry-run
```

```bash
BMSCORE_STAGE=dev pnpm shared-cluster:up
```

Creates the Aurora cluster, waits for it, and registers it in `shared_clusters`. Run it
**before** creating any organisation on a shared plan — placement refuses with a specific
error rather than writing a tenant that points nowhere.

It is deliberately not part of `infra:up`, and `infra:down` will **not** delete it: it is
tagged `bmscore:managed-by=shared-cluster-bootstrap`, while the teardown script matches
`tenant-provisioning`. Deleting it means deleting every trial tenant's data, so that is a
deliberate manual act.

### Changing a tenant's plan

```bash
BMSCORE_STAGE=dev pnpm plan:change <organisationId> show
```

```bash
BMSCORE_STAGE=dev pnpm plan:change <organisationId> downgrade
```

```bash
BMSCORE_STAGE=dev pnpm plan:change <organisationId> upgrade --plan pro
```

`upgrade` moves a shared tenant onto a cluster of its own: it suspends the tenant, builds
the cluster, `pg_dump`/`pg_restore`s the database across, flips the registry, then drops
the source database. **The tenant is offline for the duration** — `pg_dump` reads a
snapshot, so a write landing mid-copy would be silently lost, and suspension is what
prevents it. It needs `TENANT_UPGRADE_STATE_MACHINE_ARN` and only runs against deployed
infrastructure.

`downgrade` moves a tenant to the free plan and **deliberately leaves its infrastructure
alone.** A former paid tenant keeps its dedicated Aurora cluster, and keeps costing what
it cost. `plan_status: 'downgraded'` is what makes those tenants findable so their
clusters can be reclaimed deliberately; nothing reclaims them automatically.

### Trying a shared tenant locally

```bash
pnpm dev:up && pnpm dev:seed-tenant
pnpm --filter @bmscore/api dev
```

The seeder registers the Docker Postgres as the `default` shared cluster and seeds one
fixture per mode — Northwind on `pro` (dedicated), Karoo on `trial` (shared) — so
`pnpm verify:isolation` becomes a cross-mode check.

Creating an organisation on a shared plan then works through the ordinary API and reaches
`active`, because a shared tenant needs no cluster built: its cluster is the Postgres
already running, and the remaining work is the same `runTenantMigrations` the AWS task
runs. A **dedicated** plan still stays `provisioning` locally, exactly as before — there
is no Aurora to create and no Step Functions to create it.

### Still open

- **The shared→dedicated upgrade has never run on real AWS.** The state machine, the ECS
  task override and the `pg_dump`/`pg_restore` path are exercised by synth and by unit
  tests against a fake control plane only. Verify on the live stack before launch, with
  the Phase 4 and Phase 5 gaps.
- **Nothing enforces a plan.** A `free` tenant has the same limits a `pro` one does, and
  a `trial` has no expiry — `trial_days` is recorded and never read. `plan.md` §38's
  `TenantExecutionPolicy` is still not implemented (carried from Phase 3 onward), and it
  is where the enforcement belongs.
- **Nothing reclaims a downgraded tenant's dedicated cluster.** Doing it would reuse
  `migrate-tenant.ts` in the other direction; there is no button and no sweep.
- **There is one shared cluster and no placement logic.** `shared_clusters` is a table so
  a pool is additive later, but every shared tenant lands on `default`. `tenant_count` is
  advisory and `status: 'full'` is an operator stop sign nothing sets automatically.
- **`pg_dump` must not be older than the Aurora server.** The provisioning image pins
  `postgresql17-client`, while the engine version is discovered at provisioning time and
  can move ahead of it. A migration failing on a server-version mismatch is this.
- **Plan changes have no API surface**, by design — there is no cross-organisation
  operator identity to authorise one, so they are a script.

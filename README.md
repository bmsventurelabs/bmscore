# bmscore — Agentic Operations Platform

A multi-tenant SaaS for construction, property, mining, logistics and facilities
operations. The full specification lives in [`plan.md`](./plan.md); this README covers
what has been built and how to run it.

**Status: Phases 1–3 complete.** Phase 1 (AWS foundation and silo tenancy) is verified
on live AWS in `af-south-1` — two tenants provisioned end to end with 9/9 isolation
checks passing. Phase 2 (dynamic system of record) and Phase 3 (AI agents) are verified
against local PostgreSQL and a running API. Phases 4–6 (workflows, templates, hardening)
are not started; their packages exist as empty stubs so the repository layout matches
`plan.md` §3.

**Phase 3 runs on Amazon Bedrock, not OpenRouter** — `plan.md` §23 named OpenRouter; the
reasoning for the change is in the deviations table below and in `plan.md` Appendix C.
One consequence is worth stating up front: it needs **no NAT Gateway**, so the platform
still has no outbound internet route at all.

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

**One organisation = one isolated Aurora PostgreSQL cluster + one S3 bucket.**
Everything else — VPC, compute, auth, control plane — is shared. Tenancy is resolved
per request by `getTenantRuntime`, never by routing or by separate deployments.

## Repository layout

```
apps/
  web/                 SvelteKit (adapter-node), backend-for-frontend for Cognito
  api/                 Fastify API
  worker/              Background worker skeleton (real workload lands in Phase 4)
  provisioning-task/   One-shot Fargate task: tenant DB role + migrations
packages/
  shared/              Errors, logging, ids, deterministic AWS resource naming, retry
  control-plane/       DynamoDB repositories (organisations, memberships, registry, jobs)
  tenant-runtime/      getTenantRuntime — the single tenant-resolution chokepoint
  tenant-db/           TenantConnectionManager, credentials cache, tenant migrations
  auth/                Cognito JWT verification, roles, local dev JWT shim
  records/             SchemaManager, RecordEngine, IndexManager (Phase 2)
  agents/              ModelFactory, AgentFactory, ToolRegistry, permissions (Phase 3)
  files/               S3 tenant storage, presigned uploads
  workflows/ events/ templates/    Phase 4–5 stubs
infra/cdk/             AWS CDK v2 — seven stacks per plan.md §52
scripts/               Local seeding, tenant teardown, infra up/down
```

## Local development

Requires Docker, Node 24+ and pnpm 10+.

```bash
pnpm install
pnpm dev:up            # Postgres + DynamoDB Local
pnpm dev:seed-tenant   # creates fixture orgs, tenant DBs, runs migrations, prints tokens
```

The seeder prints environment variables and two bearer tokens. Put the variables in
`apps/api/.env` (see `.env.example`), then:

```bash
pnpm --filter @bmscore/api dev
pnpm --filter @bmscore/web dev
```

Local mode substitutes exactly three things: DynamoDB Local for DynamoDB, Docker
Postgres for the per-tenant Aurora clusters, and a locally-signed JWT for a Cognito
token. Every other code path — membership checks, tenant resolution, connection
pooling, migrations — is the production one. Step Functions and Aurora creation are
not emulated; `dev:seed-tenant` does that work directly, which is why local org
creation leaves a tenant in `provisioning`.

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

ALB (hourly + LCU), CloudFront (per request), three Fargate services, and one Aurora
Serverless v2 cluster **per organisation**. There is deliberately **no NAT Gateway** —
VPC interface endpoints cover ECR, Secrets Manager, CloudWatch Logs, Step Functions
and RDS, and gateway endpoints cover S3 and DynamoDB. Phase 1 has no outbound-internet
requirement; OpenRouter arrives in Phase 3 and will need this revisited.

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

## Material deviations from plan.md

Recorded per `plan.md` line 213.

| Deviation                                                                               | Reason                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript pinned to 5.9.3, not the current `latest` (7.x)                              | `typescript-eslint` declares a peer range of `>=4.8.4 <6.1.0`. Adopting TypeScript 7 would silently disable type-aware linting across the workspace. Revisit when `typescript-eslint` supports it.                                                                                                                                                                                                                                                        |
| Cognito uses `USER_PASSWORD_AUTH`, not SRP                                              | The SvelteKit server is a backend-for-frontend; the browser never contacts Cognito. Tokens live in httpOnly cookies rather than `localStorage`, so the password is only ever sent over TLS to our own server and no token is reachable from client-side JavaScript.                                                                                                                                                                                       |
| A fourth app, `apps/provisioning-task`, beyond `plan.md` §3's `web`/`api`/`worker`      | The one-shot migration runner needs RDS master-secret and secret-creation permissions the long-lived worker must not hold. Separate image, separate task role, smaller blast radius.                                                                                                                                                                                                                                                                      |
| ECS cluster and security groups live in the Network stack                               | `TenantProvisioning` and `SharedCompute` both need them. Owning them at the network layer is what keeps the CDK stack dependency graph acyclic.                                                                                                                                                                                                                                                                                                           |
| `apps/web` is excluded from the root `tsc -b` project graph                             | SvelteKit generates its own `tsconfig`; it is typechecked with `svelte-check` instead.                                                                                                                                                                                                                                                                                                                                                                    |
| Capacity policy ACU values are placeholders                                             | `plan.md` line 455 forbids inventing fixed ACU numbers before load testing. The tiering mechanism exists; the numbers are Phase 6 work. See `infra/cdk/lib/capacity-policies.ts`.                                                                                                                                                                                                                                                                         |
| Aurora engine version is discovered at provisioning time, not pinned                    | `DescribeOrderableDBInstanceOptions` returned **18.4** as the newest `db.serverless`-capable version in `af-south-1`. Any version hard-coded when the stack was written would already have been wrong.                                                                                                                                                                                                                                                    |
| The Amazon RDS CA bundle is committed at `packages/tenant-db/certs/`                    | Aurora is signed by a regional RDS root CA absent from Node's trust store, and the tasks run in isolated subnets with no route to download it at runtime. Committing it keeps the build hermetic and keeps `rejectUnauthorized: true`. Refresh from `https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem`.                                                                                                                                  |
| The web tier reaches the API over Cloud Map private DNS                                 | It cannot use the ALB — that is internet-facing and the tasks have no egress — and `localhost` is the web task itself under `awsvpc` networking.                                                                                                                                                                                                                                                                                                          |
| Cognito uses its built-in email sender                                                  | Sufficient for development; it is rate-limited and not intended for production volume. Wire SES before real user traffic.                                                                                                                                                                                                                                                                                                                                 |
| ALB listens on HTTP:80, TLS terminates at CloudFront                                    | No custom domain or ACM certificate is configured yet. Add both, then move TLS to the ALB and restrict its security group to CloudFront's managed prefix list.                                                                                                                                                                                                                                                                                            |
| **Phase 2** — Tailwind CSS v4 and shadcn-svelte added to `apps/web`                     | `plan.md` §4 names only "SvelteKit + TypeScript". The Data UI needs a grid, drawer, dialogs and comboboxes; hand-rolling them was the alternative. Installed with the `bxaH3ul6` preset, theme defaults to the system preference via `mode-watcher`. Phase 1's bespoke `app.css` palette was replaced rather than kept alongside — both systems define `--muted` and `--accent` with different meanings.                                                  |
| **Phase 2** — DDL identifiers are quoted by `quoteIdent`, not `format('%I')`            | `@bmscore/tenant-db`'s `executeFormatted` costs a round trip per statement and cannot be used for `SELECT`s that return rows, so record CRUD could not share it. Every identifier is machine-generated from a bigint sequence and re-validated against `^[a-z][a-z0-9_]*$` immediately before it reaches SQL. One mechanism, tested against hostile names in `packages/records/src/identifiers.test.ts`.                                                  |
| **Phase 2** — Relationships are many-to-many, one junction table per field              | `plan.md` §14 does not fix the cardinality. Real tenants link many machines to many technicians, so a single FK column would have needed replacing later.                                                                                                                                                                                                                                                                                                 |
| **Phase 2** — Field types cannot be changed after creation                              | `plan.md` §14 lines 683-688 explicitly permit refusing unsafe type changes rather than guessing a conversion. Delete and recreate the field instead.                                                                                                                                                                                                                                                                                                      |
| **Phase 2** — `is_required` is enforced in the application, not with `NOT NULL`         | A required field added to an already-populated collection cannot be `NOT NULL` without a backfill value there is no way to invent. Enforcing it in one place beats behaviour that depends on when the field happened to be created.                                                                                                                                                                                                                       |
| **Phase 2** — File fields are written only through the files API                        | `RecordEngine` refuses them. The S3 object lifecycle (presign → PUT → confirm) has to own attachment, or there would be two paths to the same state and nowhere to reconcile the bytes.                                                                                                                                                                                                                                                                   |
| **Phase 2** — Record listing is `POST .../records/query`, not `GET` with query params   | Filters are a nested structure and Fastify's querystring parser does not decode bracket syntax; encoding them into a URL would mean inventing a mini-format and its parser. The call would not have been cacheable either way.                                                                                                                                                                                                                            |
| **Phase 3** — Amazon Bedrock replaces OpenRouter as the AI provider                     | `plan.md` §23 names OpenRouter as the only MVP provider. Bedrock is reached over a VPC interface endpoint, so it needs **no NAT Gateway** (~$32/mo/AZ) and preserves the platform's zero-egress property; requests are SigV4-signed by the task role, so `OPENROUTER_API_KEY` disappears entirely. Cost is billed with the rest of AWS. The loss is model breadth — the allowlist is Anthropic-only, which is what `af-south-1` offers. See `plan.md` C1. |
| **Phase 3** — The model allowlist uses `global.*` inference profiles, not model ids     | Every Anthropic model in `af-south-1` is `INFERENCE_PROFILE`-only; there is no `ON_DEMAND` form to invoke. AWS's published region-compatibility table lists one model for this region and is **wrong** — the API returns ten. See `plan.md` C2.                                                                                                                                                                                                           |
| **Phase 3** — The LangGraph checkpointer is constructed from the tenant's existing pool | `PostgresSaver.fromConnString` would open a second, unmanaged pool per tenant, outside every limit `plan.md` §11 establishes. The `constructor(pool, …)` overload reuses `TenantConnectionManager`'s bounded pool, so checkpoint traffic obeys the same eviction and drain rules as everything else.                                                                                                                                                      |
| **Phase 3** — Editing an agent writes a draft; only publishing changes what runs        | `plan.md` §25 versions agents without saying what an edit does. Mutating the published version in place would change a live agent's behaviour the moment someone typed into a form, and would make the Publish button meaningless.                                                                                                                                                                                                                        |
| **Phase 3** — `ToolRegistry` ships six record tools; no delete, no workflow tools       | `plan.md` §28 lists exactly six record tools and no delete, which is followed literally — `can_delete` is honoured by the permission model but no tool consumes it. The workflow and approval tools it also lists need `WorkflowCompiler`, which is Phase 4.                                                                                                                                                                                              |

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

# bmscore — Agentic Operations Platform

A multi-tenant SaaS for construction, property, mining, logistics and facilities
operations. The full specification lives in [`plan.md`](./plan.md); this README covers
what has been built and how to run it.

**Status: Phase 1 complete and verified on live AWS (`af-south-1`).** Two tenants
provisioned end to end — register → login → create organisation → Aurora Serverless v2
cluster created → migrations run → registry `active` → API reading from the tenant's
own database — with 9/9 isolation checks passing between them. Phases 2–6 (dynamic
system of record, agents, workflows, templates, hardening) are not started. Packages
for them exist as empty stubs so the repository layout matches `plan.md` §3.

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
  records/ agents/ workflows/ events/ files/ templates/    Phase 2–5 stubs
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

| Deviation                                                                          | Reason                                                                                                                                                                                                                                                              |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript pinned to 5.9.3, not the current `latest` (7.x)                         | `typescript-eslint` declares a peer range of `>=4.8.4 <6.1.0`. Adopting TypeScript 7 would silently disable type-aware linting across the workspace. Revisit when `typescript-eslint` supports it.                                                                  |
| Cognito uses `USER_PASSWORD_AUTH`, not SRP                                         | The SvelteKit server is a backend-for-frontend; the browser never contacts Cognito. Tokens live in httpOnly cookies rather than `localStorage`, so the password is only ever sent over TLS to our own server and no token is reachable from client-side JavaScript. |
| A fourth app, `apps/provisioning-task`, beyond `plan.md` §3's `web`/`api`/`worker` | The one-shot migration runner needs RDS master-secret and secret-creation permissions the long-lived worker must not hold. Separate image, separate task role, smaller blast radius.                                                                                |
| ECS cluster and security groups live in the Network stack                          | `TenantProvisioning` and `SharedCompute` both need them. Owning them at the network layer is what keeps the CDK stack dependency graph acyclic.                                                                                                                     |
| `apps/web` is excluded from the root `tsc -b` project graph                        | SvelteKit generates its own `tsconfig`; it is typechecked with `svelte-check` instead.                                                                                                                                                                              |
| Capacity policy ACU values are placeholders                                        | `plan.md` line 455 forbids inventing fixed ACU numbers before load testing. The tiering mechanism exists; the numbers are Phase 6 work. See `infra/cdk/lib/capacity-policies.ts`.                                                                                   |
| Aurora engine version is discovered at provisioning time, not pinned | `DescribeOrderableDBInstanceOptions` returned **18.4** as the newest `db.serverless`-capable version in `af-south-1`. Any version hard-coded when the stack was written would already have been wrong. |
| The Amazon RDS CA bundle is committed at `packages/tenant-db/certs/` | Aurora is signed by a regional RDS root CA absent from Node's trust store, and the tasks run in isolated subnets with no route to download it at runtime. Committing it keeps the build hermetic and keeps `rejectUnauthorized: true`. Refresh from `https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem`. |
| The web tier reaches the API over Cloud Map private DNS | It cannot use the ALB — that is internet-facing and the tasks have no egress — and `localhost` is the web task itself under `awsvpc` networking. |
| Cognito uses its built-in email sender                                             | Sufficient for development; it is rate-limited and not intended for production volume. Wire SES before real user traffic.                                                                                                                                           |
| ALB listens on HTTP:80, TLS terminates at CloudFront                               | No custom domain or ACM certificate is configured yet. Add both, then move TLS to the ALB and restrict its security group to CloudFront's managed prefix list.                                                                                                      |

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

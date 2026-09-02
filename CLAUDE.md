# bmscore

Multi-tenant SaaS: each customer organisation gets a configurable operations platform —
their own collections, fields, records, agents and workflows — without anyone deploying
code to add them.

**Read [`docs/decisions.md`](./docs/decisions.md) before changing anything.** It is short
and it is the file that keeps you from breaking something quietly. What follows here is
only enough to orient.

## Non-negotiables

1. **One organisation = one database, one login role, one bucket.** Isolation means a role
   that reaches exactly one database — not "its own cluster", which is a plan decision.
2. **Tenancy resolves per request through `getTenantRuntime`.** Never by routing, never by
   a per-tenant deployment, never by a second copy of that logic.
3. **A browser-supplied organisation id is never authorisation.**
4. **Customer names never become SQL identifiers.** Names are metadata; identifiers are
   generated and re-validated before they reach SQL.
5. **Agents get tools, never SQL.** Every tool call re-verifies tenant, user, agent,
   collection and permission. Prompt text is not authorisation.
6. **Record mutation and outbox event commit together**; publishing happens after commit
   and may fail.
7. **Workflow state lives in the tenant's database**, never in worker memory.
8. **No process holds both a route to the internet and a route to tenant data**, and
   neither tier alone can read a connector credential: `apps/egress` has the KMS key and no
   database, `apps/api`/`apps/worker` have the database and no KMS grant. There is one NAT gateway and `apps/egress` is the only thing routed to it; it carries
   `egressSecurityGroup`, which cannot reach a tenant database. Giving it
   `appSecurityGroup`, or giving the agent tier `kms:Decrypt`, would each be one line and
   would each undo the design. `infra/cdk/test/egress.test.ts` asserts both.
9. **Admission is not authorisation.** A channel is a new _caller_ of an existing agent, so
   its actor is the channel and its reach is exactly that agent's grants. `public` and
   `linked` have identical blast radius; channels get no grant axis of their own.

## Layout

```text
apps/       web (Next.js + Chakra UI) · api (Fastify) · worker · provisioning-task
            email-sender (Lambda image, no VPC)
            ingress (messaging webhooks; isolated, no egress)
            egress (connectors, channels, MCP — the ONLY task with a NAT route)
packages/   control-plane · tenant-runtime · workspaces · tenant-db · records
            agents · workflows · events · auth · files · templates
            connectors (Xero, Sage) · channels (WhatsApp; Slack/Telegram written, not shipped)
            notifications (email, out of the VPC) · inbox (in-app, in the tenant db)
            shared
infra/cdk/  eight stacks: network, control-plane, auth, messaging, notifications,
            tenant-provisioning, shared-compute, observability
            test/egress.test.ts is the standing check on the rule below
scripts/    operator commands and live verification
docs/       decisions, architecture, runbooks, results
```

## Working on it

```bash
pnpm dev:up && pnpm dev:seed-tenant     # local Postgres, DynamoDB Local, ElasticMQ
pnpm typecheck && pnpm lint && pnpm test
pnpm infra:synth                        # after any CDK change
pnpm --filter @bmscore/infra-cdk test    # the egress audit; also runs under `pnpm test`
pnpm email:drain                        # render queued email locally, without sending
```

Tests run real DDL against real PostgreSQL on purpose — a mocked pool proves the generated
SQL matched what we expected, not that PostgreSQL accepts it.

**`tsx watch` does not follow workspace packages.** Editing `packages/*/src` while a dev
app is running changes nothing that app can see; rebuild and restart. Tests are unaffected.

## Verifying against real AWS

```bash
pnpm infra:up                           # ~15 min; tear down with infra:down when done
pnpm verify:isolation                   # the launch-blocking rule
pnpm acceptance                         # all 34 acceptance criteria
pnpm verify:restore                     # the tenant restore drill
```

`pnpm infra:down` also deletes tenant clusters and buckets that CloudFormation has never
heard of. Leaving the stack up bills for every tenant Aurora cluster.

## Where to look

| Question                                         | File                                                                                       |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| Why is it built this way? What must I not break? | [`docs/decisions.md`](./docs/decisions.md)                                                 |
| How does it fit together?                        | [`docs/architecture.md`](./docs/architecture.md)                                           |
| What is being built next, and in what order?     | [`docs/roadmap.md`](./docs/roadmap.md) — staged; take one stage per session                |
| What do the numbers say?                         | [`docs/load-test-results.md`](./docs/load-test-results.md)                                 |
| What is proven, and what only looks proven?      | [`docs/acceptance-results.md`](./docs/acceptance-results.md)                               |
| It is broken at 2am                              | [`docs/runbooks/`](./docs/runbooks/)                                                       |
| Can I add a cross-tenant admin surface?          | [`docs/operator-console.md`](./docs/operator-console.md) — the answer is "not by accident" |
| The original 4,000-line spec                     | [`docs/archive/plan.md`](./docs/archive/plan.md) — history, not instruction                |

Code comments cite `plan.md §N` and `plan.md line N`. Those refer to the archived file,
which is kept byte-identical so the line numbers still resolve.

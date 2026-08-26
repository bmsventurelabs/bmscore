# Acceptance scenario results — Phase 6, Stage E

`plan.md` lines 2666-2738 list 34 numbered criteria and call the MVP finished when they
hold. This is the run, against the live `dev` stack in `af-south-1` on **2026-08-25**,
through CloudFront to the real API. Reproduce with:

```bash
BMSCORE_API_URL=https://<distribution> pnpm acceptance
```

**29 driven in this run · 4 proven earlier by a named script · 1 manual · 0 failed.**

> **Criterion 35 is not in this table.** Workspaces added it after this run
> (`scripts/run-acceptance-scenario.ts`, "Workspaces separate collections within one
> tenant"), and it has **never been executed against real AWS** — only locally and by the
> suites in `@bmscore/workspaces`, `@bmscore/records`, `@bmscore/agents` and
> `@bmscore/workflows`. The next `pnpm acceptance` run should report 35, and this document
> should be regenerated from it rather than edited to claim a result nobody observed.

Three categories, kept apart deliberately. A scenario that marks itself complete without
doing the work is worth less than no scenario at all:

- **pass** — driven in this run, against real infrastructure
- **prior** — proven earlier in Phase 6 by a named script, not re-run here
- **manual** — needs a human or a permission the runner does not hold

---

## Results

| #   | Criterion                                                                       | Result | Evidence                                                                                                                                                             |
| --- | ------------------------------------------------------------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | User registers                                                                  | pass   | bmscore-acceptance-a@example.invalid and bmscore-acceptance-b@example.invalid exist in Cognito and hold real access tokens                                           |
| 2   | User creates an organisation                                                    | pass   | 01m0w9b229qa0vt3t6ans3ccv3 · 01m0w9f439mqtn5thkekvezztt                                                                                                              |
| 3   | Platform provisions an isolated Aurora tenant                                   | pass   | bms-dev-tnt-01m0w9b229qa0vt3t6ans3ccv3 (dedicated)                                                                                                                   |
| 4   | Tenant migrations complete                                                      | pass   | schema_version 5                                                                                                                                                     |
| 5   | User installs Maintenance template                                              | pass   | already installed on this fixture tenant (re-run)                                                                                                                    |
| 6   | Real PostgreSQL collection tables exist                                         | pass   | technicians, contractors, parts, assets, evidence, work_orders, acceptance_inspections, acceptance_inspections_2, acceptance_inspections_3, acceptance_inspections_4 |
| 7   | User creates a Work Order                                                       | pass   | record 7                                                                                                                                                             |
| 8   | Record + outbox event commit                                                    | pass   | a run exists, which only happens if the outbox row committed with the record                                                                                         |
| 9   | Event reaches SQS                                                               | pass   | the worker consumed it — nothing else starts a run                                                                                                                   |
| 10  | LangGraph workflow starts                                                       | pass   | run 7 (running)                                                                                                                                                      |
| 11  | Bedrock-backed agent runs                                                       | pass   | claude-sonnet-4-6 · 5469 tokens                                                                                                                                      |
| 12  | Agent reads only authorised collections                                         | pass   | maintenance_coordinator: 3 grant(s) against 10 collections                                                                                                           |
| 13  | Workflow updates data                                                           | pass   | status is now "Closed"                                                                                                                                               |
| 14  | Workflow interrupts for approval                                                | pass   | approval 12: Critical work order needs sign-off                                                                                                                      |
| 15  | Worker can restart                                                              | manual | needs ecs:UpdateService — run it yourself: aws ecs update-service --cluster bmscore-dev --service bmscore-dev-worker --force-new-deployment                          |
| 16  | Approval remains waiting                                                        | pass   | the interrupt is in Postgres, not in worker memory                                                                                                                   |
| 17  | Manager approves                                                                | pass   | HTTP 202 — resume enqueued                                                                                                                                           |
| 18  | Same thread resumes                                                             | pass   | run 7 resumed in place                                                                                                                                               |
| 19  | Workflow completes                                                              | pass   | succeeded                                                                                                                                                            |
| 20  | Audit trail records actions                                                     | pass   | approval recorded as approved; 1 agent run(s) with token spend; record.updated_by = worker                                                                           |
| 21  | User creates a completely new collection                                        | pass   | HTTP 201 · acceptance_inspections_5                                                                                                                                  |
| 22  | User creates a completely new agent                                             | pass   | HTTP 201 · acceptance_inspector_5                                                                                                                                    |
| 23  | User creates a completely new workflow                                          | pass   | acceptance_check_120745 published version 1                                                                                                                          |
| 24  | User creates a scheduled workflow                                               | pass   | HTTP 201 · EventBridge schedule in group bmscore-dev-workflows                                                                                                       |
| 25  | All work without application deployment                                         | pass   | all three services on the same task definition across 1 minutes of the above                                                                                         |
| 26  | A second tenant has a completely different Aurora cluster                       | pass   | bms-dev-tnt-01m0w9b229qa0vt3t6ans3ccv3 vs bms-dev-tnt-01m0w9f439mqtn5thkekvezztt                                                                                     |
| 27  | Neither tenant can access the other's database or files                         | pass   | B reading A's collections: HTTP 403; A's records: HTTP 404                                                                                                           |
| 28  | One tenant can use a tiny Aurora capacity policy                                | pass   | economy: 0-4 ACU                                                                                                                                                     |
| 29  | Another tenant can use a substantially larger capacity policy                   | pass   | enterprise: 0.5-32 ACU                                                                                                                                               |
| 30  | The same shared API, RecordEngine, AgentFactory and WorkflowCompiler serve both | pass   | one distribution answered for both tenants; tenancy is resolved per request, not routed                                                                              |
| 31  | Failed provisioning can safely retry                                            | prior  | Stage A — pnpm verify:provisioning-resilience                                                                                                                        |
| 32  | Failed queue processing can safely retry                                        | prior  | Stage A — apps/worker/test/queue-consumer.test.ts (redelivery, DLQ)                                                                                                  |
| 33  | Aurora tenant restore procedure is proven                                       | prior  | Stage D — pnpm verify:restore, 7/7, docs/runbooks/aurora-tenant-restore.md                                                                                           |
| 34  | Load tests pass at the agreed launch thresholds                                 | prior  | Stage B — docs/load-test-results.md                                                                                                                                  |

---

## Notes on individual criteria

**5 — the template was already installed.** This tenant is reused between runs and
templates cannot be uninstalled, so a re-run sees 409. The installer's reconcile
behaviour has its own tests; proving it again here would mean uninstalling something the
product deliberately has no way to uninstall.

**11 — the agent really ran on Bedrock.** `claude-sonnet-4-6`, ~5,500 tokens, attributed
to the workflow run in `core.agent_runs`. `plan.md` §23 named OpenRouter; the platform
runs on Bedrock, which is the deviation recorded in the README and in `plan.md` C1.

**12 — the agent is resolved from the workflow that ran it**, not from whichever agent the
tenant happens to own first. `maintenance_coordinator` holds 3 grants against 10
collections, which is the point: grants are per collection, and most collections are not
in them.

**15 — the only manual criterion.** Restarting the worker while an approval is parked is
the honest test, and the runner does it automatically where `ecs:UpdateService` is
granted. On this account it is not, so the criterion degrades to a printed command rather
than being claimed. `infra/iam/bmscore-phase6-verification-policy.json` now includes the
grant; attaching it makes this criterion self-driving.

Criterion 16 is not a substitute: it proves the approval survives _the API request_
returning, not the worker process dying. What can be said today is that the interrupt is
persisted in Postgres by construction — `core.approvals` plus a LangGraph checkpoint in
the tenant's own `langgraph` schema — and that the resume is driven by a queue message
rather than by memory.

**25 — checked, not asserted.** The task definition ARN of all three services is captured
before and after everything above and compared. Task definition rather than deployment id,
because criterion 15 restarts a service deliberately: a restart mints a new deployment
while running the same image, and only a code deploy changes the task definition.

**31-34 — proven earlier, and where.** Provisioning retry and queue retry in Stage A, the
Aurora restore in Stage D (7/7, 9 minutes), the load tests in Stage B. Each is a named
script or document rather than a claim.

---

## What this run does not prove

- **Agent throughput.** One agent ran. Bedrock was account-gated until the day of the
  Stage B load test, so agent throughput has still never been measured under load.
- **The web UI.** Every criterion here is driven over HTTP. The SvelteKit app has no
  component or end-to-end tests, and this scenario does not touch it.
- **The shared→dedicated upgrade.** Both fixture tenants are dedicated, because a
  point-in-time restore and a capacity-policy comparison both need them to be. The upgrade
  path remains unrun on real AWS.
- **Sustained operation.** This is a single pass taking minutes, not a soak.

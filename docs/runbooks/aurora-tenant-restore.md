# Runbook — restoring one tenant's database

**Phase 6, Stage D. Covers `plan.md` §51 and acceptance criterion 33.**

This is the procedure for putting one organisation's data back to how it was at some
earlier moment, without touching any other tenant. It is written to be followed at 2am by
someone who did not write it.

---

## What is promised

|                         |                                                                                                                               |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| **Recovery window**     | **14 days.** Any point in time within it, to the second.                                                                      |
| **Granularity**         | One tenant. One organisation's cluster, restored alone.                                                                       |
| **What is covered**     | Everything in the tenant's Postgres database: records, collections, workflow definitions, LangGraph checkpoints, the outbox.  |
| **What is not covered** | Files in the tenant's S3 bucket. Read [Files are not restored](#files-are-not-restored) before promising anything about them. |
| **Not available**       | Shared-cluster tenants (`infra_mode: shared`). See [Restoring a shared tenant](#restoring-a-shared-tenant).                   |

Fourteen days is a decision, not a default — `plan.md` §51 forbids inventing a retention
period without deciding the SLA. It is set in two places that must stay equal:
`BackupRetentionPeriod` in `infra/cdk/lib/tenant-provisioning-stack.ts` and
`scripts/provision-shared-cluster.ts`, and `NoncurrentVersionExpiration` on the tenant
bucket in the same provisioning stack.

**There is no Backtrack.** Aurora's rewind-in-place feature is MySQL-only; Aurora
PostgreSQL has never had it. Every recovery here creates a **new cluster** and points the
tenant at it. That is a constraint, and it is also what makes this procedure safe to run:
the original cluster is never modified, so every step is reversible.

---

## Before you start

1. **Permissions.** `pnpm tenant:restore` needs a policy the CDK deployer does not have.
   See "Tenant restore permissions" in [`infra/iam/README.md`](../../infra/iam/README.md).
   Without it the first call fails with `rds:RestoreDBClusterToPointInTime` denied.
2. **Know the organisation id.** Everything is keyed on it.
3. **Know what you are restoring to.** "Before the bad import" is not a timestamp. Find
   one — from the audit trail, from CloudWatch logs, from the customer.

Check the tenant is restorable at all, and to when:

```bash
BMSCORE_STAGE=prod pnpm tenant:restore <organisationId> status
```

That prints the registry row, the cluster's `earliest_restorable_time` and
`latest_restorable_time`, and every snapshot. **If your target time is before
`earliest_restorable_time`, stop.** Nothing in this repository can reach it; the only
remaining option is a manual snapshot older than the window, if one exists.

---

## The procedure

`plan.md` §51 states it as five steps. Here they are, mapped to what actually runs:

```text
restore tenant cluster  →  pnpm tenant:restore … restore
       ↓
verify application schema  ─┐
       ↓                    ├─ both happen after the switch. See "Why the order is inverted".
update Tenant Registry      │
       ↓                   ─┘
switch tenant runtime   →  the same command; the registry patch *is* the switch
       ↓
validate                →  sign in as the tenant and read something
```

### 1. Dry run

Always. It prints the target names, the restorable window, and what it would change,
and touches nothing:

```bash
BMSCORE_STAGE=prod pnpm tenant:restore <organisationId> restore --to 2026-08-25T09:15:00Z --dry-run
```

### 2. Restore and switch

```bash
BMSCORE_STAGE=prod pnpm tenant:restore <organisationId> restore --to 2026-08-25T09:15:00Z
```

Or `--latest` for the most recent restorable moment, or `--from-snapshot <id>` when the
source cluster is gone.

What it does, in order:

1. Refuses immediately if the tenant is on a shared cluster.
2. Restores into a new cluster named `<source>-r<timestamp>`, inheriting the source's
   subnet group, security groups and Serverless v2 scaling configuration. Inheriting
   rather than re-deriving matters: a restored cluster with the wrong subnet group is
   unreachable from the application and looks like a successful restore until someone
   uses it.
3. Creates the writer instance. A restored Aurora cluster has none, and a cluster with no
   writer has an endpoint that resolves and refuses connections.
4. Sets the tenant `suspended`, patches `cluster_identifier` / `cluster_arn` /
   `writer_endpoint`, sets it `active` again. The suspension is deliberate: an `active`
   row mid-switch could serve pre-restore data from a pool that has not been evicted yet.

Expect **20-40 minutes**, nearly all of it waiting for AWS. The script polls and logs
what it is waiting for.

Two things make the switch work with no deployment and no credential changes, both worth
knowing because a change to either breaks this silently:

- **The application role and its password are restored with the database.** Postgres
  roles live inside the database, so `runtime_secret_arn` still authenticates against the
  restored cluster. Nothing is re-issued, and nothing in Secrets Manager changes.
- **`TenantConnectionManager` evicts a pool whose endpoint has changed.** See `getPool`
  in `packages/tenant-db/src/tenant-connection-manager.ts` — a cached pool whose endpoint
  no longer matches the registry is dropped rather than reused. That is what turns a
  DynamoDB attribute into a runtime switch.

### 3. Validate

Sign in as a user of that organisation and read a record the restore should contain.

This is the only step that proves the application schema survived, and it has to be done
by a human against the running application.

### 4. Decommission the old cluster

Only after validation. It is still running and still billing.

```bash
BMSCORE_STAGE=prod pnpm tenant:restore <organisationId> decommission --cluster <old-identifier>
```

It refuses to delete the cluster the registry currently points at, refuses a cluster not
tagged for that organisation, and takes a final snapshot that it prints the restore
command for.

---

## If validation fails

Roll back. It is one attribute and takes seconds, because the old cluster was never
touched:

```bash
BMSCORE_STAGE=prod pnpm tenant:restore <organisationId> rollback --to-cluster <old-identifier>
```

Then work out what was wrong with the restore — the restored cluster is still there to
inspect, and restoring again to a different timestamp costs nothing but time.

---

## Why the order is inverted

`plan.md` §51 puts "verify application schema" before "update Tenant Registry". This
procedure does it after, and the reason is architectural rather than an oversight.

Tenant databases sit in isolated subnets with no route from outside the VPC. That is the
property the whole siloed data plane exists to provide. Nothing on an operator's laptop
can open a psql session against a tenant cluster — verifying the schema before the switch
would require a bastion host and a permanent route into the tenant network, which is a
larger security decision than this runbook should make quietly.

What makes the inversion safe is that the switch is reversible in seconds and the source
cluster is untouched. Validating after a reversible switch costs a minute of that
tenant's downtime. Validating before it costs a permanent hole in the network boundary.

---

## Files are not restored

An Aurora restore rewinds records. It does not rewind S3.

The tenant bucket has **versioning enabled** and a lifecycle rule expiring noncurrent
versions after the same 14 days, so an individual object that was overwritten or deleted
can be recovered — but that is a per-object operation, not part of this procedure.

Practically, after a restore:

- A file uploaded **after** the restore point still exists in the bucket. Its record does
  not. It is orphaned, not lost.
- A file **deleted** after the restore point has a delete marker. Its record is back.
  Restore the object version by removing the delete marker.

```bash
aws s3api list-object-versions --bucket <s3_bucket> --prefix <key>
aws s3api delete-object --bucket <s3_bucket> --key <key> --version-id <delete-marker-id>
```

Tell the customer this explicitly. "We restored your data" means their records; their
attachments are a separate conversation.

---

## Restoring a shared tenant

`pnpm tenant:restore` refuses, and the refusal is the correct behaviour.

A point-in-time restore rewinds a **cluster**. On a shared cluster that is every tenant on
it, so recovering one customer this way would silently roll back all their neighbours.

The path for a shared tenant is:

1. Restore the shared cluster to a **new** cluster, which nobody is pointed at.
2. `pg_dump` the one tenant's database out of it and `pg_restore` it over the live one.
   `apps/provisioning-task/src/migrate-tenant.ts` already does exactly this pair of
   operations for the shared→dedicated upgrade; pointing it at a restored cluster is the
   work.
3. Delete the restored copy.

This is **not implemented**. Doing it by hand needs a task inside the VPC — the same
constraint as above. If a shared tenant needs a restore before it is built, the fastest
safe route is to upgrade them to a dedicated cluster first (`pnpm plan:change`), which
already runs that dump/restore machinery, and then use this runbook.

---

## Drill evidence

Acceptance criterion 33 requires the procedure to be _proven_, not documented. It was run
on the live `dev` stack in `af-south-1` on **2026-08-25**, against a real dedicated tenant
created through the ordinary public API. Reproduce it with `pnpm verify:restore`.

**Method.** Two records either side of a chosen point in time. A restore that returns data
proves nothing on its own — the question is whether it landed on the moment asked for, so
R1 had to come back and R2 had to be gone.

```text
R1 written           10:38:03Z
restore point        10:38:50Z   <- Aurora's own LatestRestorableTime, not a number we chose
R2 written           10:40:3xZ
restore requested    10:40:38Z   pnpm tenant:restore <org> restore --to 2026-08-25T10:38:50.401Z
tenant switched      10:49:56Z
```

| Check                                                       | Result                                           |
| ----------------------------------------------------------- | ------------------------------------------------ |
| R1 written before the restore point                         | pass                                             |
| Restore point read from Aurora rather than invented         | pass — `LatestRestorableTime`                    |
| R2 written after the restore point                          | pass                                             |
| Tenant switched to a new cluster                            | pass — `...ymgedj` to `...ymgedj-r202608251040`  |
| The application reads the restored cluster                  | pass — HTTP 200, no redeploy, no new credentials |
| R1 survived                                                 | pass                                             |
| **R2 is gone — the restore landed on the requested moment** | pass                                             |

**7/7.**

**Recovery time: 9 minutes** wall clock, from issuing the command to the tenant serving
requests from the restored cluster — roughly four minutes of Aurora restore, four of
writer creation, seconds of registry patch. Budget longer for a real tenant: this database
was minutes old and nearly empty, and restore time scales with volume size.

**The two properties this depends on both held, unmodified.** The application read the
restored cluster with the credentials it already had — the Postgres role came back with
the database — and nothing was redeployed or restarted, because the connection manager
dropped the pool whose endpoint had changed.

### What the drill caught

Running it was worth more than writing it. Three things only a live run found:

1. **CloudWatch refuses `SEARCH` in alarms**, including inside `MAX()` or `SUM()`. Three
   observability alarms rolled the stack back on first deploy. Dashboards may search;
   alarms may not.
2. **A quoted search prefix is an exact match, not a prefix.** Every tenant-database
   widget was quietly returning nothing, which looks exactly like an idle stage.
3. **`decommission` needs `rds:CreateDBClusterSnapshot`**, not only `rds:DeleteDBCluster`.
   RDS authorises the forced final snapshot as its own action, and the drill hit it half
   way through — writer already deleted, cluster delete refused. The policy in
   `infra/iam/` now grants both.

### Not covered by this drill

- **Restoring days back rather than minutes.** The fixture cluster was minutes old, so the
  restore point was too. The mechanism is identical at fourteen days; the duration is not.
- **A large tenant.** Restore time scales with volume size and this volume was empty.
- **The decommission guard against another tenant's cluster.** The "wrong identifier"
  guard was exercised only against a cluster that does not exist; proving the tag check
  refuses a _different tenant's_ live cluster needs two tenants and a deliberate mistake.
- **A shared tenant**, which this procedure explicitly cannot serve — see above.

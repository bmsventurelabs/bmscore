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

**9. No process holds both a route to the internet and a route to tenant data.** Tenant
databases have no route from outside the VPC — that half is unchanged, and is why the
restore runbook validates _after_ the cutover and why a bastion host is a security
decision rather than a convenience.

The other half used to read "there is no NAT gateway and nothing needs one", and since
§2.27 that is no longer true: connectors and channels talk to Xero, Sage and Meta, none of
which is an AWS service and none of which can be reached by adding an endpoint. So there
is one NAT gateway, one subnet group routed to it, and one service in that group.

The replacement is a stronger statement than the one it replaces, and it is asserted at
synth time by `infra/cdk/test/egress.test.ts` rather than trusted:

- no `PRIVATE_ISOLATED` subnet's route table has a route to a NAT gateway or an internet
  gateway — appending a `PRIVATE_WITH_EGRESS` group does not touch them, because CDK wires
  NAT routes only into subnets of that type;
- `tenantDbSecurityGroup` admits exactly `appSecurityGroup`;
- the one task with egress, `apps/egress`, carries `egressSecurityGroup`, which is absent
  from that list and therefore cannot open a socket to any tenant cluster;
- no service in the egress subnets uses `appSecurityGroup`.

A prompt injection that reaches the agent tier finds no egress; a compromise of the egress
tier finds no data. That is the property, and it survives the NAT.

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

> **"Zero egress" described the VPC until Stage 14, and now needs two footnotes.**
>
> The first is email. It cannot be reached through an interface endpoint — Resend is not an
> AWS service — so `NotificationsStack` runs three Lambda functions with **no VPC
> attachment at all**, and §1.9 holds because those functions have no route _into_ the VPC
> either. The boundary between them is an SQS queue. See §2.15.
>
> The second is `apps/egress`. There is now one NAT gateway and one subnet group routed to
> it, for connectors and channels (§2.27). **The reasoning above is unaffected**: Bedrock
> still has an interface endpoint, agents still reach it without leaving the VPC, and the
> agent tier still has zero egress — which matters more now than it did, because the agent
> tier is what reads messages from the public. What changed is that one small, stateless
> service was given a route out, and §2.28 records why that service can never be given a
> route to tenant data.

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

The alternative was a NAT gateway. The decision was right and one sentence of the reason
was wrong, so both are recorded here rather than the paragraph being quietly rewritten.

> **The error, stated plainly.** This section used to say a NAT gateway "would give
> **every** task in the isolated subnets general internet egress as a side effect". That is
> not how AWS routing works. A NAT grants egress to subnets whose **route table points at
> it**, and to nothing else. With the `subnetConfiguration` this platform had at the time —
> PUBLIC and PRIVATE_ISOLATED only — setting `natGateways: 1` would have changed nothing
> at all, because CDK wires NAT routes only into `PRIVATE_WITH_EGRESS` subnets and there
> were none. Stage 14 added a third subnet group for exactly that reason (§2.27).

The decision itself stands, on the argument that survives the correction: a NAT bills
hourly whether or not traffic flows, and email needed **no** capability a queue and a
non-VPC Lambda could not give it. Declining infrastructure because a cheaper mechanism does
the whole job is right; declining it because of a routing property it does not have was
luck. §2.27 is the case where no cheaper mechanism does the job.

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

### 2.17 An invitation is a hash in a table and a token in an inbox

The row holds `sha256(token)`; the plaintext exists for the length of one request and
then only in somebody's mail. Two consequences follow that look like bugs until you know
this: **resending mints a new token** rather than repeating the old one, because there is
nothing left to repeat and the previous link stops working the moment it does; and a
table dump is not a set of usable invitations.

A plain SHA-256, not Argon2. Password hashes exist to make _low-entropy_ secrets
expensive to guess, and this is 32 bytes from `randomBytes` — there is no dictionary to
slow down, and a deliberately slow comparison would only make accepting slow.

**Accepting is authenticated and matched against the invited address.** A link travels by
email and gets forwarded, so possession is not enough. The address is read from Cognito
with the caller's own access token — not from the JWT, which on an access-token pool
carries no `email` claim at all, and not from the `users` projection, which §Stage 1
explicitly allows to lag. A projection that is a second stale is a cosmetic fault
everywhere else in the platform and would be an authorisation fault here.

**The membership is written before the invitation is spent.** Reversed, a failure between
the two burns the invitation and leaves the person outside with nothing to click and
nobody to ask but an admin.

### 2.18 Ownership has one entrance, and the last owner cannot leave by any exit

`PUT .../members/:userId` assigns `admin` or `member` and nothing else; an invitation
cannot name `owner` either. The only route that produces an owner is
`POST .../members/:userId/transfer-ownership`, which requires an owner and promotes the
target _before_ stepping the caller down — so a failure between the two writes leaves two
owners rather than none.

The guard against orphaning is checked twice, and the second check is the interesting
one. "At least one row in this organisation has role owner" is a property of a query, not
of the item being written, so no conditional write expresses it: it is checked before, and
then **checked again afterwards and rolled back** if the count reached zero. That handles
the case the first check cannot — two owners demoting themselves at the same instant, each
seeing the other still in place. Both roll back, the organisation keeps two owners, and a
surprised administrator is the worst outcome. Ending with zero owners would be
unrecoverable by anybody, because §2.11 declines to invent a platform operator who could
repair it.

**None of this adds a role.** Still `owner`/`admin`/`member`, still one total order (§4).
What is narrowed is who may be _made_ what, which is a rule about the routes rather than
about the vocabulary.

### 2.19 Anything rendered on both sides formats with named defaults, never the environment

Found by clicking, which is the only way it is ever found. The user-preferences preview
crashed its page with a React hydration mismatch: the server rendered
`2 Mar 2026, 00:30` and the browser rendered `Mar 2, 2026, 12:30 AM` for the same
instant. `Intl.DateTimeFormat` with no locale and no `timeZone` asks the **running
environment** — Node's on the server pass, the viewer's machine on hydration — so the
same input produced two answers and React threw the tree away.

So an absent preference resolves to a named default (`en-GB`, `UTC`), not to
`undefined`. The rule generalises past dates: **a component that renders on the server
and hydrates in the browser must be a pure function of its props.** Locale, timezone,
`Date.now()` and `Math.random()` are all the same bug wearing different clothes.

It is also the more honest answer. The platform does not know a viewer's timezone until
they set it, and quietly reading it from the browser would make the setting look
decorative while giving a different result per device.

`apps/web/src/lib/format.ts` holds this, and it is also where the §3 `DATE` trap is
finally enforced rather than merely remembered: a calendar date is rearranged as a
string and never parsed, an instant is the only thing given a zone. The two are separate
functions so that using the wrong one has to be typed out deliberately.

### 2.20 Deleting stopped being dropping

Soft delete (migration `0008`) turned every `DELETE` in the record and schema layers into
a `deleted_at` tombstone. Four consequences are load-bearing:

**The physical object survives.** A tombstoned collection keeps its
`data.collection_<id>` table; a tombstoned field keeps its column. That is what makes
restore a one-column update rather than a rebuild that could not recover the data
anyway. `physical_table` and `physical_column` therefore keep **unconditional**
uniqueness — the names are still taken — while the keys people type
(`(workspace_id, key)`, `(collection_id, key)`) became **partial** unique indexes over
live rows, so a trashed key can be reused.

**Unique field indexes exclude tombstones.** They already excluded NULLs; they now
exclude deleted rows too. Without it, deleting an invoice and re-entering its number
fails against a row nobody can see. The consequence is that _restoring_ can fail, and
correctly so — the value may have been taken since.

**The purge sweep does records only.** `TrashSweeper` deletes rows past the fourteen-day
window (§2.12's number, shared with Aurora retention and the S3 noncurrent window).
`SchemaManager.purgeCollection` and `purgeField` exist, are tested, and are deliberately
**not** called from the sweep or reachable over HTTP: dropping a customer's table is DDL
taking an ACCESS EXCLUSIVE lock, and that is an operator action with a person behind it,
not something a timer does at three in the morning. Tombstoned tables cost storage until
then. That is a limitation, not an oversight.

**A second delete is a 404.** `deleteRecord` carries `AND deleted_at IS NULL`, so
deleting twice tells the caller the record is already gone rather than silently moving
the timestamp.

### 2.21 In-app notifications live in the tenant database, so the bell is organisation-scoped

A notification carries tenant content — an approval's title, a workflow's name, a link
into somebody's data. `plan.md` line 223 keeps operational customer data in the tenant's
own cluster and out of the shared control plane, and a bell reading "Refund for order
4471 needs approval" is exactly that. DynamoDB would have made one query serve a
cross-organisation bell and would have moved fragments of every tenant's data into the
one place that is shared.

**The cost is stated rather than worked around: switching organisations switches the
bell.** Activity and Approvals are already organisation-scoped for the same reason.

Three further decisions worth knowing:

- **`workspace_id` is nullable.** An approval belongs to a workspace; a membership change
  belongs to the organisation and to no workspace in it. Reads still carry a workspace
  predicate for the rows that have one (§1.11), so somebody removed from Sales stops
  seeing Sales' notifications even though the rows are still addressed to them.
- **`dedupe_key` with a partial unique index** is what makes delivery from an
  at-least-once queue idempotent. Without it the outbox reconciler's republish is a
  second copy in somebody's bell.
- **The bell does not poll.** The badge is server-rendered with the page it sits on. A
  five-second poll per open tab, per user, against a per-tenant Aurora cluster that the
  economy capacity policy exists to let sleep, is a standing cost on every customer to
  shave seconds off a notice. If real-time matters later it should arrive as a push.

**`packages/inbox`, not `packages/notifications`.** That package is email, and §4's
naming rule applies — but the decisive reason is deployment: `apps/email-sender` imports
it and has **no VPC attachment**, so it cannot reach a tenant database at all. Putting
tenant-DB code there would hand the one deployable that must stay outside the VPC a
dependency it could never use.

### 2.22 `TenantExecutionPolicy` needs no distributed semaphore, because the tenant's own database is one

plan.md §38 states the problem exactly: _"Database noisy neighbours are removed by siloed
Aurora. Shared worker capacity still requires fairness."_ Each tenant has its own database,
so nobody starves anybody else's queries; the **worker fleet and API tasks** are what one
tenant can monopolise.

§38 permits skipping "strict globally distributed tenant semaphores" unless load testing
demands them, and it turns out none is needed for a structural reason rather than as a
concession: **every one of a tenant's runs is recorded in that tenant's own database.**
So the count and the insert happen in one transaction holding a `pg_advisory_xact_lock`,
which is a _strict_ limit for that tenant however many API tasks and workers are running.
Redis would coordinate processes that already share a stricter coordination point.

Three consequences worth knowing:

- **It counts `running`, not `waiting`.** A run parked on an approval holds no worker —
  that is the point of checkpointing it — so counting it would tell a tenant with three
  long approvals they are at capacity while using none of it.
- **It refuses; it does not queue.** Holding a request open until capacity frees turns a
  fast refusal into an HTTP timeout and holds an API task hostage to the contention the
  limit exists to prevent.
- **An unresolvable plan means unlimited, not zero.** Refusing every run because a
  _limit_ could not be read would take a tenant down to enforce a cap that exists to stop
  them taking others down.

### 2.23 Rate limiting is per task, and that multiplication is stated rather than hidden

The counters live in each API task's memory, so a tenant's effective limit is `apiMinTasks`
times the configured number — twice, today. That is a property of the implementation, not
an accident:

- A shared counter needs a shared store, and §4 excludes Redis without a measured
  requirement. Abuse of an authenticated per-tenant API _by its own customers_ is not
  that requirement: the limiter exists to stop a runaway script and a misconfigured
  integration, and 2× a generous limit stops both.
- DynamoDB counters would add a round trip to **every request in the platform** to bound
  a case that has never occurred.

The window is fixed rather than sliding, so a short 2× burst across a boundary is
possible. Both facts are in the plugin's header; if a measured need appears, the store is
the seam to replace.

### 2.24 An API key is a delegation, and may not manage credentials or membership

Same token design as invitations (§2.17) — 32 random bytes, stored only as a SHA-256 —
with two differences that follow from a key living for months rather than a week: a
**scannable `bmsk_` prefix** so push protection and secret scanners can find one in a
commit, and a **lazily written `last_used_at`** so "which of these can I safely revoke?"
is answerable without putting a write in front of every authenticated request.

Two rules are load-bearing:

**A key acts as its creator.** Every record it writes and every audit row it produces
names that person, so revoking the key later still leaves a readable history. An actor id
pointing at a deleted credential would be a dead end in the one place that must not have
one.

**A key may not manage keys, members or invitations.** `rejectApiKey` guards those routes
as a `preHandler`. A credential that can mint another is one that revoking does not
contain — the same reasoning §2.11 applies to inventing a platform-operator identity, one
level down. The role a key carries may also never exceed its creator's, and `owner` is not
in the schema at all.

### 2.25 Erasure pseudonymises the audit trail; it does not delete it

A person's identity is in five places, and four of them can simply be erased: Cognito, the
`users` projection, `memberships`/`invitations`, and tenant-side references. The fifth —
`core.audit_events` — **cannot be, and must not be.** The audit trail is the compliance
surface: it is the record that proves what happened to _other people's_ data, and deleting
rows from it on request destroys it for the next person exercising the same right.

So the actor becomes `erased:<sha256(tenant_id + user_id)>` — irreversible, stable within
one tenant so a sequence still reads as one actor, and **different across tenants** so two
organisations' logs cannot be correlated to re-identify somebody across the boundary the
platform exists to keep.

Records also survive, with the identity removed: they are the organisation's data, and the
organisation is the controller with its own obligations over them.

`planErasure` produces a plan and a list of what will remain with a reason for each; it is
deliberately **not** an executor. Erasing somebody means touching every tenant database
they belonged to, which is an operator action with a person watching — see
[`operator-console.md`](./operator-console.md).

---

### 2.26 The shell has two levels, and one Chakra system underneath it

`apps/web` had two shells. `app/(workspace)/` was a **sibling** route group to
`app/(org)/`, so entering a workspace replaced the organisation rail with a workspace
rail carrying Data / Automations / AI. The product's hierarchy is
`organisation → workspace → tool`, and that arrangement made the middle term invisible:
you had not gone deeper, you had gone somewhere else, and the way back was an arrow in a
tooltip.

The workspace subtree now lives at `app/(org)/w/[workspaceKey]`. **No URL changed** —
route groups do not appear in paths — but the rail, the command palette, the theme sync
and the display preferences are mounted once, above both levels, rather than duplicated
by a second shell that had to be kept in step. `WorkspaceHeader` and `WorkspaceNav` are
what a workspace adds; `app/(org)/(dashboard)/layout.tsx` holds the page gutter the
dashboard needs and a full-bleed tool must not have.

Three consequences worth knowing before undoing any of them:

- **The shell is viewport-height, not `min-height`.** Each of the five tool pages used to
  measure `100dvh` for itself, and none of them subtracted the mobile bar above them.
  `ResponsiveShell` is pinned to the viewport, so height arrives as `flex: 1` and the
  scrolling belongs to whatever should own it — the dashboard layout for documents, the
  grid or canvas for a tool.
- **The rail defaults to expanded everywhere.** It used to collapse itself inside a
  workspace, which reads as the rail jumping when you navigate. The stored preference is
  now the only thing that changes it.
- **One command palette.** Two would both bind Cmd-K. The workspace layout is below it and
  cannot pass anything up, so `lib/command-targets.ts` derives the workspace's
  destinations from the path instead of a registration context.

Underneath both levels is a real Chakra system (`src/theme/`) rather than
`defaultSystem` — tokens, semantic tokens, recipes and slot recipes, with navy as the
default `colorPalette`. Two things about it that cost time to learn:

- `createSystem(defaultConfig, …)` **deep-merges** semantic tokens, and Chakra writes its
  own as `{ _light, _dark }`. An override written `{ base, _dark }` merges _into_ that and
  leaves `_light` intact, which then wins in light mode — the override silently does
  nothing. `theme/semantic-tokens.ts` emits all three keys through one `mode()` helper for
  exactly this reason. The app ground stayed white for an hour because of it.
- **Responsive `display` is for one component in two sizes, not two components.**
  `display={{ base: 'none', md: 'flex' }}` renders _both_ branches, so switching between
  a docked panel and a drawer that way mounts the list twice and leaves queries finding
  two of everything. It is also invisible to jsdom, which does not evaluate media queries
  in `getComputedStyle`, so such a component cannot be tested at all.
  `components/use-media-query.ts` renders one branch, at the cost of the first paint
  always being the wide one.
- **A styled `<button>` needs an explicit `color`.** It inherits the user agent's
  `buttontext`, not the page's foreground — which looks deliberate in light mode and makes
  the text vanish in dark. The `workflowNode` recipe shipped without one and every
  canvas node lost its own name in dark mode. Any recipe rendering a `button` or `input`
  sets `color` explicitly.
- **A `'use client'` module must not export an object literal of components.**
  `export const EditorSurface = { Root, Header, … }` type-checks, lints, and fails at run
  time with "Element type is invalid… but got: undefined" on every page that renders it:
  a client module's exports become client _references_, and property access does not
  survive one. Export the parts individually and assemble the namespace with
  `export * as` in a barrel — which is how Chakra itself ships `Dialog.Root`.
- `components/ui/provider.tsx` **is no longer a generated snippet.** Comments in
  `app/layout.tsx` and `globals.css` used to cite that fact to explain why neither of them
  touched it; those comments have been corrected. A future Chakra CLI snippet must not
  overwrite it.

### 2.27 One NAT gateway, one subnet group, one service in it

The platform ran for six phases with `natGateways: 0`, and twice declined a NAT for a good
reason: §2.1 chose Bedrock over OpenRouter because an interface endpoint did the whole job,
and §2.15 sent email through a queue and a non-VPC Lambda for the same reason. Both stand.

Connectors and channels are the case where no cheaper mechanism exists. Xero, Sage, Meta and
Slack are not AWS services; there is no endpoint to add, no queue that reaches them, and no
Lambda arrangement that avoids the question — a file-heavy accounting API is a long-lived
conversation, not a fire-and-forget message.

**What was built is one NAT gateway and one new subnet group.** `network-stack.ts` gains a
third `subnetConfiguration` entry (`PRIVATE_WITH_EGRESS`, `cidrMask: 24`) and `apps/egress`
is the only occupant. The existing `private` group is untouched — CDK wires NAT routes only
into `PRIVATE_WITH_EGRESS` subnets — which was verified by diffing the synthesised templates
against `HEAD` before any deploy rather than assumed: every existing subnet came out
byte-identical, logical id and CIDR, and the isolated route tables still carry no routes at
all.

Three things worth knowing before changing any of it:

- **One NAT, not one per AZ.** The second AZ's egress crosses an AZ boundary, which at these
  volumes costs cents and halves a standing charge that bills whether or not an agent ever
  runs.
- **Appending is safe; reordering is not.** CDK allocates subnet CIDRs group by group in
  array order, so a new group at the end leaves every existing subnet alone. Inserting one
  in the middle would renumber the rest, and a subnet replacement on a VPC holding live
  tenant Aurora clusters is unrecoverable. Run `cdk diff` and confirm no existing subnet
  shows replacement.
- **No new VPC endpoints.** Interface endpoints live in the isolated subnets with CDK's
  default security group, which admits 443 from the whole VPC CIDR; the egress subnets reach
  the same ENIs over the VPC-local route. Duplicating them would add an ENI per service per
  AZ and buy nothing.

### 2.28 The egress service must never hold `appSecurityGroup`

This is the one-line change that would undo the whole design, so it is stated on its own.

`appSecurityGroup` is authorised on `tenantDbSecurityGroup` port 5432 — every application
task can reach every tenant Aurora cluster. `apps/egress` has a route to the internet. A
process holding both is the exfiltration path invariant 9 exists to deny, and it would
deploy, pass its health checks and run perfectly.

So egress carries `egressSecurityGroup`, which is **absent** from `tenantDbSecurityGroup`'s
ingress rules. `appSecurityGroup` gets an ingress rule _into_ the egress group on 3000 so
api and worker can call it; that is inbound to egress and grants egress nothing.
`infra/cdk/test/egress.test.ts` asserts both halves, and three deliberate defects were
introduced and reverted to confirm it fails on each rather than passing vacuously.

Two more separations of the same kind:

- **Egress is granted no secret prefix at all.** The one that would have been reached for
  is `secret:bmscore/<stage>/tenant/*`, which `grantControlPlaneAccess` hands to every
  application task and which holds **tenant database passwords**. Egress has neither that
  nor a connector prefix of its own: tenant tokens are KMS ciphertext in the tenant's own
  database (below), and the only secret it reads is the per-deployment OAuth _app_
  credential, injected by ECS at task start.
- **Egress owns the credential lifecycle, and the API never sees a token.** An OAuth code
  exchange needs network access, so the token necessarily materialises in egress. Sending it
  back to the API to be stored would put live third-party credentials in the tier that also
  holds the keys to every tenant's database, for no gain. Egress **seals** the credential on
  exchange and re-seals it on every refresh; what comes back is ciphertext the API cannot
  open, plus the fact that a connection exists and what it connected to.

**Three credential paths, and they are deliberately different shapes.** Confusing them is
how a secret ends up in the wrong tier, so they are named here once:

| What                                                                           | Where                                                                                                 | Written by                                                 |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Connector **app** credentials (a Xero client id and secret) — per deployment   | `bmscore/<stage>/connector-apps`, injected into the egress task by ECS as `CONNECTOR_APP_CREDENTIALS` | an operator, once                                          |
| Connector and channel **tenant** tokens — per organisation                     | **encrypted in that tenant's own database**, under one KMS key                                        | `apps/egress` seals them; the caller stores the ciphertext |
| Channel **signing** secrets (a Meta app secret) — per provider, per deployment | `bmscore/<stage>/channel/<provider>`                                                                  | an operator, once                                          |

The app credentials are injected through ECS `secrets` rather than `environment`, so the
client secret is never in the task definition — which is readable by anyone holding
`ecs:DescribeTaskDefinition`, the same reasoning that keeps the email webhook's signing key
out of a Lambda environment variable.

**Tenant tokens moved out of Secrets Manager, and the posture improved rather than being
traded away.** They lived at `bmscore/<stage>/connector/<organisationId>/<provider>`, one
secret each. Two problems:

- **Cost.** Secrets Manager bills per secret per month. A thousand tenants with ten
  connections each is ten thousand secrets — roughly $4,000 a month to store tokens,
  growing linearly and forever. One KMS key is about a dollar.
- **Blast radius**, which is the more interesting one. Secrets Manager is a **store**:
  `secretsmanager:GetSecretValue` on a prefix lets a compromised egress enumerate and read
  every tenant's tokens in a loop, needing nothing from anybody. KMS is a **function** and
  holds no ciphertext at all, so a compromised egress can decrypt only what it is _handed_
  — and the only thing that can hand it anything is the agent tier, reachable solely from
  inside the VPC.

So the ciphertext lives in the tenant's own database (migration `0013`) and the split is:

- `apps/egress` holds the KMS grant and **no database**. It can decrypt, and it cannot find
  anything to decrypt.
- `apps/api` and `apps/worker` hold the database and **no KMS grant**. They carry ciphertext
  that is opaque to them.

Neither tier alone can produce a usable credential. `egress.test.ts` asserts the second
half, because it is the one a single IAM line could undo — and that assertion had to be
written twice. The first version read only `AWS::IAM::Policy` and reported the API tier
clean while it demonstrably held `kms:Decrypt`, because CDK had moved the grant into an
`AWS::IAM::ManagedPolicy` overflow. Whether a role's policy overflows depends on generated
resource-name lengths, which depend on the **stage name** — so the same code was clean
under one stage and not under another. A negative control is what caught it, and it is the
reason this file insists on them.

**Encryption context is load-bearing.** Every blob is bound to `{organisationId, provider}`
as authenticated data the decrypt must reproduce. Without it, an agent tier that was
confused or compromised could hand egress organisation A's blob while claiming to be B and
receive A's token in the response. This is also why one platform key is enough: the
separation is in the context, not in the key.

Two consequences worth knowing before changing anything here:

- **Egress cannot persist, so a refreshed token comes back in the response.** Xero rotates
  the refresh token and invalidates the old one the moment it is used, so a caller that
  ignores the `credential` field has permanently disconnected that tenant — and the symptom
  appears an hour later as an unexplained 400. There are exactly two callers and both write
  it back.
- **Revoking destroys the ciphertext**, it does not merely mark the row. A revoked
  connection that kept its blob would still be usable by anything that could reach egress.
  The row survives for the audit trail (§2.20's tombstone reasoning); the credential does
  not.

**One credential does pass through `apps/api`, and the exception is named rather than
hidden.** A WhatsApp Business access token is issued in Meta's dashboard for a person to
copy — there is no exchange to move into egress — so it necessarily arrives through a
browser. `PUT .../channels/:key/credential` forwards it to egress, which seals it and hands
back ciphertext the API stores in `core.channel_credentials`. The plaintext exists in this
tier for the life of one request and is never written or logged: `app.ts` redacts
`req.body` explicitly so that stays true even if body logging is switched on later.

**A reply can only be sent to somebody who wrote in first (§2.29).**

Egress accepts a reply addressed to any recipient from anything on `appSecurityGroup`,
which without a control makes it a way _out_ of the platform: a compromised worker could
pump a tenant's data to an attacker's phone number in four-kilobyte chunks, and nothing
would object. The obvious fix — have egress check for a real conversation — needs a
database, and giving it one to close this would trade a narrow hole for the much wider one
this whole design exists to prevent.

So the attestation travels with the message. `apps/ingress` is the only component that can
honestly say a number wrote in, because it verified the provider's signature over that very
body; it mints an HMAC ticket naming the sender, and egress verifies it against the
recipient re-derived from the request. Changing the recipient invalidates the signature.

The key is one secret injected into **both** task definitions by ECS at task start, so
neither task holds a Secrets Manager grant for it and the value is in neither task
definition.

Three things it deliberately does not do, stated so nobody assumes otherwise:

- **The reply text is not signed.** It is written by the agent on every turn, so binding it
  would mean ingress predicting the answer. A compromised worker can still say the wrong
  thing to a genuine customer — a far narrower channel than an arbitrary recipient, and the
  per-organisation rate limit in egress is what keeps it a trickle.
- **Tickets are not single-use.** Egress holds no state and so cannot remember a spent one.
  The bound is the 24-hour expiry, chosen to match WhatsApp's own session window: outside it
  a free-form reply is refused by Meta anyway, so the ticket dies exactly when the ability
  to use it does.
- **It does not authenticate the caller.** Egress still trusts anything on
  `appSecurityGroup`; what changed is that trust no longer extends to choosing a recipient.

**Egress has no database of any kind** — no tenant pool, no control-plane client, no
registry lookup. That is not an omission to be filled in later. The argument that it is safe
to give this process internet access rests entirely on it having nothing else, so anything
that would give it state is a change to the platform's security model rather than a
convenience.

`apps/ingress` is the mirror image and belongs alongside: it is the most publicly exposed
service in the platform and the least capable. Three grants — read the channel signing
secrets, read one control-plane table, send to the workflow queue — and no route out,
because receiving needs none. In particular it does **not** call `grantControlPlaneAccess`,
which hands over all ten tables read-write; `channel-endpoints` was placed in
`UNGRANTED_CONTROL_PLANE_TABLES` so that granting it stayed a decision rather than a default.

### 2.29 Admission is not authorisation

A channel is a **new caller of an existing agent**, not a new kind of agent.

A channel is created with an admission policy: `linked`, where the sender must match a
contact (an organisation member, or a nominated collection and field such as
`Customers.phone`), or `public`. It is tempting to read that as a permission setting. It is
not, and the difference is the whole of this section.

The actor for everything a channel causes is `{ type: 'channel', id: 'channel:<key>' }` —
never the matched person. A phone number is not a login (§1.3), and a resolved contact goes
into the system prompt as _orientation_, below the platform framing, saying in as many words
that it is not proof of who is typing and grants nothing.

**So `public` and `linked` have identical blast radius.** The agent's own collection,
workflow and connector grants bound both, equally. What differs is who may spend the
tenant's tokens — a cost question, handled by a per-sender rate limit in the worker, where
the tenant's database is (§2.22), rather than in the per-task in-process limiter (§2.23)
whose counters multiply by task count.

Three consequences follow, and each was decided rather than discovered:

- **Channels need no grant axis of their own, and must never be given one.** A permission
  attached to the caller would be a way to give a channel more reach than the agent it
  calls, which is exactly the laundering §28 exists to prevent. What they need instead is a
  publish gate: making a channel live requires an admin to review that agent's current
  grants, and the confirmation carries a fingerprint of them — so widening the agent between
  reading the list and confirming it fails rather than quietly going live.
- **Routing is on the destination, never the sender.** `channel-endpoints` maps _our_
  address to an organisation. Keying on the sender would make the control plane a directory
  of every end customer's phone number across every tenant, in the one place §2.25's erasure
  machinery cannot reach — erasure runs per tenant database, and the control plane is not
  one.
- **Admission is decided in the tenant's database**, which is why `apps/ingress` forwards
  everything signature-valid. Matching a sender against `Customers.phone` is a query against
  a tenant's own collection; ingress has no tenant database and must not pre-filter. The
  refusal happens in the worker, before an agent run starts.

One thing decided deliberately rather than met later: `agent_threads.created_by` holds
`channel:<key>` for a channel conversation, so `requireOwnedThread` — which matches on the
caller's own user id — never matches it, and a customer's conversation does not appear in
any staff member's thread list. That is intended: these are not staff conversations, and the
channel UI reads them from `core.channel_conversations` instead.

**Also true, and stated once so nobody rediscovers it:** channel conversations get no token
streaming and one message per turn, and WhatsApp's 24-hour session window means anything
sent outside it must be a pre-approved template rather than free text.

---

## 3. Traps

Environment facts that cost a failure to learn. None are guessable, and most fail in a way
that points somewhere else.

### AWS

| Trap                                                                                                                                                                                                                                                                                                                     | What you see                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| **Step Functions renames SDK fields** — only the first letter of an initialism stays capitalised: `DBClusterIdentifier` → `DbClusterIdentifier`. `action`/`iamAction` keep original casing, which is what makes it easy to get wrong.                                                                                    | `SCHEMA_VALIDATION_FAILED` at **deploy**, never at synth                                    |
| **RDS through Step Functions does not resolve default KMS keys.** Both `KmsKeyId` and `MasterUserSecretKmsKeyId` must be named explicitly.                                                                                                                                                                               | `The specified KMS key [null]`                                                              |
| **`rds:CreateDBCluster` authorises against the DB subnet group too**, not just the cluster.                                                                                                                                                                                                                              | AccessDenied naming a `subgrp:` resource you never mentioned                                |
| **Bedrock's published region-compatibility table is wrong.** It listed one model for `af-south-1`; the API returns ten. Query the API, never the documentation.                                                                                                                                                          | A single-model MVP, and a NAT gateway for everything else                                   |
| **A `global.*` inference profile needs three IAM ARNs**, one with an **empty region** — routing picks a region at request time, so none can be named.                                                                                                                                                                    | AccessDenied naming a resource the policy author never referenced                           |
| **Bedrock gates models four ways** and only one is queryable: IAM, account entitlement, the Anthropic use-case form, and Marketplace subscription permissions. Three of the four surface as `AccessDeniedException`; the use-case gate surfaces as `ResourceNotFoundException`, which reads like a typo in the model id. | `pnpm bedrock:check` is the only answer to "what can this account actually run?"            |
| **CloudWatch alarms cannot use `SEARCH` at all** — not even wrapped in `MAX()` or `SUM()`. Dashboards can; alarms cannot.                                                                                                                                                                                                | Stack rollback: `SEARCH is not supported on Metric Alarms`                                  |
| **A quoted CloudWatch search term is an exact match, not a prefix.** `"bms-dev-tnt-"` matches a cluster named exactly that, of which there are none.                                                                                                                                                                     | An empty graph that looks like an idle stage                                                |
| **Deleting a cluster with a final snapshot needs `rds:CreateDBClusterSnapshot`** as well as `rds:DeleteDBCluster`.                                                                                                                                                                                                       | Failure half way through, writer already deleted                                            |
| **Deploy and teardown need different permissions.** Deploying delegates to the CDK execution role; teardown deletes tenant resources CloudFormation has never heard of, under your own credentials.                                                                                                                      | `infra:down` fails part way and leaves clusters billing                                     |
| **CDK asset staging must exclude `cdk.out`** — it copies the repo tree, and `cdk.out` is inside it. `.dockerignore` does not cover this.                                                                                                                                                                                 | `ENAMETOOLONG`                                                                              |
| **`aws-cdk-lib` has no EventBridge Scheduler endpoint constant.** The service exists; the convenience list does not have it. Use `new ec2.InterfaceVpcEndpointAwsService('scheduler')`.                                                                                                                                  | No route to `CreateSchedule`: the API sits in the isolated subnets, which have no NAT route |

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
- **`z.record()` is a poor tool parameter** — several providers reject a JSON Schema object
  with **no declared properties**. Declaring the _value_ type is the fix and is what
  `recordValuesArg` does: `z.record(z.string(), z.union([...]))` emits `additionalProperties`
  with a typed `anyOf`, which was checked against the emitter rather than assumed. A
  docstring in that function used to claim the schema had been "restated as an explicit
  `additionalProperties` object" as though the `z.record` call were the unfixed version;
  it was the fixed version, and the comment now says so. The tempting alternative — taking
  a JSON string — satisfies any provider and makes the model construct JSON by hand, which
  it is measurably worse at. Connector and MCP arguments dodge this entirely by declaring a
  schema per operation.

### Local development

- **`tsx watch` does not follow workspace packages.** Apps import `@bmscore/*` by package
  `main`, which is `dist/`. Editing a package while a dev app runs changes nothing the app
  can see. Rebuild and restart. Tests are unaffected — vitest resolves source.
- **A shared column list used by both a single-table query and a joined one must be
  table-qualified**, or the join is untested by construction. It fails as
  `column reference "id" is ambiguous`, at run time, inside the worker.
- **A soft-delete predicate on the nullable side of a `LEFT JOIN` belongs in the JOIN,
  not the `WHERE`.** `LEFT JOIN core.fields f ... WHERE f.deleted_at IS NULL` reads
  correctly and is wrong: for a collection whose _only_ field is deleted, the join emits
  one row carrying that timestamp, the `WHERE` discards it, and **the collection
  disappears from metadata entirely** — no error, no fields, no collection, while the
  table sits there unreachable. In the JOIN condition the same predicate drops the field
  and keeps the collection. This is the exact shape of the trap above, one level down.
- **A `timestamptz` round-tripped through a JavaScript `Date` loses microseconds.**
  Reading a tombstone's `deleted_at` and sending it back as a parameter to match rows
  deleted at the same instant matches _nothing_, because the driver truncated it to
  milliseconds. It fails as an empty result, which looks exactly like "there was nothing
  to restore". Compare timestamps in SQL — join the row and read the column there —
  rather than sending one back.
- **Real AWS credentials are needed locally** now that agents run on Bedrock. DynamoDB
  Local ignores credentials entirely, so omit the fake ones and let the default provider
  chain supply a real profile.
- **`apps/api` has no dotenv loader.** Variables must be exported into the environment —
  and **not with `set -a; . apps/api/.env`**, which is the obvious way and breaks.
  `DEV_AUTH_PUBLIC_JWK` is a JSON object, so the shell splits it on whitespace and strips
  its braces; the API then dies in `buildTokenVerifier` with
  `SyntaxError: Expected property name or '}' in JSON at position 1`, which points at the
  auth code rather than at how the variable was loaded. Read the file and pass it as an
  env map instead (a four-line node launcher does it), or export each variable with the
  value quoted.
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

**"visual workflow canvas" left this list, and it is worth saying why rather than
quietly deleting it.** `automations/flow-canvas.tsx` exists and renders a workflow as a
graph. What it is not is the thing this line excluded: a canvas people _author_ on, with
free-form node placement and edges drawn by hand. The canvas here is a **read-only
projection of a definition edited elsewhere** — the layout is derived, not stored, so
there is no canvas state to persist, migrate or resolve conflicts in. That is the whole
of the cost the exclusion was avoiding. A canvas you can drag nodes on would still be a
non-goal, and would still cross this line.

**"WhatsApp" left this list, and like the canvas it is worth saying why rather than quietly
deleting it.** It was excluded as a _channel product_ — a messaging surface with its own
conversation model, its own identity, and its own permissions — and that reading of it is
still a non-goal. What was built instead is one adapter behind a channel abstraction, where
a WhatsApp message is a new **caller** of an existing agent and carries no identity and no
grants of its own (§2.29). The cost the exclusion was avoiding was a second permission
model; there isn't one. A WhatsApp inbox that people work in, with assignment and
escalation, would still cross this line.

```text
mobile apps · Deep Agents · multi-agent hierarchies
formulas · rollups · lookups · advanced analytics · BI engine
user JavaScript · raw SQL actions · plugin marketplace
billing/payments · enterprise SSO · SCIM · complex custom RBAC
Redis · Kafka · Temporal · Kubernetes
multi-region active-active · automatic Aurora tenant migration · custom customer VPCs
predictive maintenance · route optimisation
```

The infrastructure list has a qualifier the others do not: Redis, Kafka, Temporal and
Kubernetes are excluded **unless an actual measured requirement justifies them**. Load
testing has so far justified none of them.

**Redis's exclusion stopped being a default in Stage 9.** Per-tenant execution limits are
the requirement that would have justified it — a counter shared by every API task and
worker — and it turned out not to need one, because every run is recorded in the tenant's
own database and an advisory lock there is stricter than a Redis semaphore would be
(§2.22). The exclusion now rests on a case that was actually made rather than on one
never being tried. The counter-example is in §2.23: the rate limiter _is_ per task, and
says so, because a round trip on every request in the platform is a worse trade than a
limit that multiplies by task count.

---

## 5. Still open

Current as of the close of Phase 6. Each is a deliberate gap, not an oversight.

**Enforcement**

- ~~**Almost nothing enforces a plan.**~~ Partly closed by Stage 9.
  `TenantExecutionPolicy` is implemented (§2.22): concurrent agent runs and workflow runs
  are capped per tenant, enforced under an advisory lock in the same transaction as the
  insert, and displayed as quota figures that are now true. **`trial_days` is still
  recorded and never read**, and nothing expires a trial.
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
- ~~**There is no UI for creating a workspace, managing its members, or granting a
  share.**~~ Closed by Stage 4: `/settings/workspaces` renames and manages membership,
  `/settings/sharing` grants and revokes. Creating a workspace was already possible from
  `/workspaces`.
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
- ~~**`apps/web` has no component or end-to-end tests.**~~ Half closed by the UI
  refactor's Stage A: the `web` vitest project runs on `jsdom` with Testing Library, and
  covers the shell's structure — nav, breadcrumb, active state, the route tree itself.
  **There is still no end-to-end test.** Playwright was declined twice before and is not
  here now, so nothing proves a real browser, a real server render or a real navigation,
  and the entry below it still stands. Every UI defect this repo has shipped was found by
  a person clicking — Stage 5's hydration mismatch (§2.19), Stage 11's render function
  crossing the RSC boundary, and Stage A's own wordmark wrapping to three lines in the
  collapsed rail, which the harness now has a regression test for **because** clicking
  found it first.
- **A workspace cannot tell an owned collection from a shared one.**
  `MetadataCache.list` returns both, and `ReachableSet` knows the ceiling on each, but
  `toView` in `apps/api/src/routes/collections.ts` drops `workspaceId` and the ceiling, so
  the browser receives an undifferentiated list. Two things follow: Data cannot show
  "shared from X" or hide schema actions the workspace may not perform, and the add-field
  dialog offers every collection as a relationship target when the schema manager only
  accepts own-workspace ones — so the user gets a 400 rather than a filtered picker.
  Nothing is _unsafe_: the refusal happens server-side either way. Closing it means adding
  the owner key and the four ceiling booleans to the collection view, which is additive
  and read-only, and was deliberately left out of a UI-only refactor.
- **`apps/web` was never in the typecheck gate.** The root `tsconfig.json` references
  every package and app except `apps/web`, so `pnpm typecheck` had never compiled it and
  three type errors had accumulated unnoticed. Fixed by appending
  `pnpm --filter @bmscore/web typecheck` to the root script — a Next app with `noEmit`
  cannot join the `tsc -b` project graph without `composite`, which conflicts with it.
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
- **There is no data processing agreement.** Stage 12 records terms acceptance against a
  version and describes the processing accurately on `/legal/privacy`, but a DPA is a
  contract with liability, sub-processors and jurisdiction in it and has to be drafted by
  somebody qualified to sign it. The terms page says it is not there rather than shipping
  a placeholder somebody would rely on.
- **Erasure is a plan, not an executor** (§2.25). `planErasure` says what would be
  pseudonymised and where; carrying it out spans every tenant database a person belonged
  to, which is cross-organisation authority — see
  [`operator-console.md`](./operator-console.md) before building it.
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

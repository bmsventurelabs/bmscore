# Roadmap: the app-wide platform layer

What is missing from the shell around the product, staged so each stage is independently
shippable and small enough to execute in one sitting without carrying the others' context.

Companion documents:
[`decisions.md`](./decisions.md) (what must not break) ·
[`architecture.md`](./architecture.md) (what exists) ·
[`acceptance-results.md`](./acceptance-results.md) (what was proven).

**Read [`decisions.md`](./decisions.md) before starting any stage.** Several stages below sit
directly against an invariant, and each one says which.

---

## Why this document exists

bmscore has a deep vertical product — collections, records, agents, workflows, workspaces,
tenant isolation — sitting on an application shell that assumes a single human. That is not
an oversight inside the vertical product; it is a layer that was never started.

The evidence. **Stages 1 to 13 are done** — the rows they closed are struck through and
kept, because what was true and why it stopped being true is more use than a shorter table.

| Observation                                                                                                                                                                                          | Where                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| ~~**Nobody can join an organisation.**~~ Closed by Stage 3: an `invitations` table, four admin routes, a public preview and an authenticated accept — plus member management and ownership transfer. | `routes/invitations.ts`, `routes/members.ts`                |
| ~~**There is no user profile anywhere.**~~ Closed by Stage 1: a `users` projection, `GET`/`PATCH /api/me`, and an organisation directory. The cookie remains as a fast-path label only.              | `routes/users.ts`, `server/profile.ts`                      |
| ~~Consequently the `user` field type renders a raw Cognito `sub`.~~ Closed by Stage 1 for the `user` cell, the `user` picker, approvals and the run detail. Audit rows got theirs in Stage 9.        | `lib/people.ts`, `cell-value.tsx`                           |
| ~~**An organisation cannot be renamed.**~~ Closed by Stage 4: `PATCH /api/organisations/:id`, admin or better, behind the General tab.                                                               | `apps/api/src/routes/organisations.ts`                      |
| ~~**The audit trail is write-only.**~~ Closed by Stage 9: `/settings/security-log` reads it with keyset pagination, resolves actors to names, and carries the workspace predicate §1.11 requires.    | `core.audit_events`, `packages/records/src/audit-reader.ts` |
| ~~**Every delete is a hard delete.**~~ Closed by Stage 8: `deleted_at` on records, collections and fields, a trash with restore, and a purge sweep at fourteen days.                                 | `record-engine.ts:326`                                      |
| ~~**The theme toggle is built and imported by nothing.**~~ Closed by Stage 5: `enableSystem` is on, `/account/appearance` sets it and `ThemeSync` applies the stored choice per browser.             | `components/ui/color-mode.tsx`                              |
| ~~**The shell is desktop-only by construction**~~ Closed by Stage 11: a drawer and hamburger below `md`, and a collapse the person controls rather than the route.                                   | `responsive-shell.tsx`, `sidebar-collapse.tsx`              |

---

## Cross-cutting decisions

Settled. Stages assume these rather than re-deriving them; overturning one is a decision
about the whole roadmap, not about a stage.

### 1. The user directory is a control-plane projection

A DynamoDB `users` table (PK `user_id`, GSI on `email`) holds email, display name and
preferences. The API task gets **no Cognito admin IAM**.

Rejected: `AdminGetUser`/`ListUsers` per request, which grants the API task admin powers over
the user pool and puts a paginated Cognito call in front of every list that renders people;
and per-tenant user tables, which duplicate identity per tenant and need a fan-out on every
profile change.

### 2. Email leaves through a non-VPC Lambda, and uses Resend

`network-stack.ts` set `natGateways: 0`, and api, web and worker all run `PRIVATE_ISOLATED`
with `assignPublicIp: false`. **No task in this platform could reach `api.resend.com`**, and
that was deliberate — §2.1 chose Bedrock over OpenRouter precisely to avoid a NAT gateway.

> **Still true of every task named above, and no longer true of the VPC.** Stage 14 added
> one NAT gateway and one `PRIVATE_WITH_EGRESS` subnet group holding `apps/egress` alone
> (§2.27). The isolated subnets are untouched and still have no internet route, so the
> queue-and-Lambda design below is unchanged and remains correct — email still leaves
> through a function with no VPC attachment, because that is cheaper and more separated
> than routing it through the new subnet would be.

So the boundary is a queue. VPC tasks publish an email job to a new standard SQS queue (the
SQS interface endpoint already exists); a Lambda deployed **outside the VPC** consumes it and
calls Resend. Every task in the isolated subnets keeps zero egress, and §1.9 holds because
the sender has no VPC attachment at all.

The honest cost: email becomes asynchronous only, and there is one more deployable.

### 3. Email templates live in the control plane

An `email-templates` DynamoDB table backs _all_ outbound mail — invites, notifications,
welcome, verification, password reset. The consequence is not optional: routing auth mail
through our own templates means replacing Cognito's built-in sender with a
`CustomEmailSender` trigger. See Stage 2.

### 4. Naming

`packages/templates` already means _starter collection templates_. Email templates go in
`packages/notifications`, and the table is `email-templates`. Do not overload the word.

### 5. Headless backends fold into settings

Workspace rename, workspace membership, cross-workspace shares and usage are all tested
backends with no UI. They join Stage 4 rather than getting a stage each — the best value per
line of code in this document.

---

## Stage 1 — Identity foundation — **done**

Everything below blocked on being able to name a person, so this went first. What follows
is what was built, kept in the imperative it was written in; the notes marked **Shipped**
record where it landed and the two places the plan met something it had not anticipated.

**Control plane.** Add `'users'` to the table-name union in `packages/shared/src/naming.ts`
and a table in `infra/cdk/lib/control-plane-stack.ts`, following the `memberships` pattern —
it already carries an organisation-scoped GSI and is the shape to copy. Add
`users.repository.ts` beside `MembershipsRepository` and wire it into `control-plane.ts`.

**Population.** A Cognito **PostConfirmation** Lambda trigger (non-VPC) writes the projection
row. Registration today happens entirely in `apps/web` against Cognito and never touches the
API (`register/actions.ts` → `lib/server/cognito.ts`), so a trigger is the only hook that
catches every path — including invite-accept in Stage 3. Note `fullname` is already a mutable
standard attribute and the register form already collects it: **display names exist in
Cognito today and are merely unreadable.** Add a backfill script under `scripts/` for users
who registered before this.

**API.**

- `GET /api/me` — reads the projection.
- `PATCH /api/me` — display name and preferences. Calls Cognito `UpdateUserAttributes` with
  the **caller's own access token**, so no admin IAM is needed; the `CognitoIdp` interface
  endpoint already exists. Then writes the projection.
- `GET /api/organisations/:organisationId/users` — the directory. Resolve through the
  memberships GSI, then batch-get projection rows.

**Web.** Replace the display-only email cookie with the real profile, keeping the cookie as a
fast-path label. Then render people wherever an id currently appears: the `user` field cell,
approvals, activity.

**Done when** a user id never appears in the UI where a person is meant to.

**Shipped.** Two departures from the plan above, both forced by the code rather than
chosen:

- **`GET /api/me` self-heals.** The plan has the PostConfirmation trigger as the only
  writer, and a backfill script for everyone older than it. But the trigger must swallow
  its own errors — Cognito treats a throwing PostConfirmation as a failed confirmation,
  which would cost someone their account to save a display name — so a missing row is a
  reachable state, not only a historical one. `GET /api/me` therefore reads Cognito with
  **the caller's own access token** (`GetUser`, the same no-admin-IAM mechanism `PATCH`
  uses for `UpdateUserAttributes`) and writes the projection from it. The backfill script
  still exists, and its job is now other people's member lists rather than this route.

- **The `user` field picker moved off workspace members.** It listed
  `GET .../workspaces/:key/members`, which needs workspace admin — so an ordinary member
  editing a `user` field got a text box and typed a raw Cognito `sub`. A `user` field
  holds an _organisation_ member, so the directory was always the correct set; it is also
  readable by everyone, which is what the picker needed.

`PATCH /api/me` has no UI yet and is not meant to: Stage 5 owns user settings, and this is
the storage it expects to find. `scripts/dev-seed-tenant.ts` now seeds a named colleague
per organisation — with a `core.workspace_members` row, since a plain member gets no
implied workspace access — so every screen that renders a person has more than one.

---

## Stage 2 — Email delivery — **done**

**Infra.** In `messaging-stack.ts`, a **standard** (not FIFO) notifications queue plus DLQ,
alongside the existing FIFO workflow queue. Standard deliberately: email needs no per-record
ordering, and putting it on the FIFO queue would serialise it behind record events and couple
it to the worker. Then a new deployable, `apps/email-sender` — a Lambda with **no VPC
attachment**, SQS-triggered, Resend key in Secrets Manager.

**Packages.** `packages/notifications` carries template resolution, rendering, and an
`EmailPublisher` following the `EventPublisher` interface in
`packages/events/src/event-publisher.ts` — including its in-memory and in-process variants,
which is how the rest of the repo stays testable without AWS. Plus the `email-templates`
table, repository and seeded defaults.

**Cognito migration.** Add a `CustomEmailSender` trigger so welcome, verification and
password-reset mail renders from our templates and sends through Resend, replacing
`UserPoolEmail.withCognito()` — which §5 already flags as rate-limited and development-only.

> **Trap.** `CustomEmailSender` requires a KMS key, and the Lambda must decrypt the code
> itself. The cheaper-looking `customMessage` trigger only rewrites the body — Cognito still
> does the sending, so it does not remove the rate limit. They are not substitutes.

Finish with bounce and complaint handling, and a send log, so a failed invite is diagnosable.

**Done when** a template edited in the control plane changes the next email sent, and nothing
inside the VPC has gained egress.

**Shipped.** Both halves verified locally: a `user.welcome` row edited in DynamoDB Local
changed the very next message drained off ElasticMQ, with no restart and no redeploy; and
the synthesised templates were read by hand and showed `natGateways: 0`, no internet route
on either isolated subnet, and no `VpcConfig` on any Lambda in the platform.

> **Corrected in Stage 14.** That second half described a _manual_ reading of the templates
> and this entry implied a standing check. There was none: no `infra/cdk/test/`, no `test`
> script, no import of `aws-cdk-lib/assertions` anywhere, and the root `vitest.config.ts`
> globbed only `packages/*` and `apps/*` — so a test placed under `infra/cdk` could not even
> have been collected. Stage 14 wrote the check and widened the glob; `natGateways: 0` is no
> longer the assertion, but the property that replaced it is stronger. See §1.9.

Three departures from the plan above:

- **An eighth stack, `NotificationsStack`.** The three functions need the notifications
  queue, the email tables and a KMS key, and the user pool needs two of those back — so
  the wiring had to live somewhere that both Auth and Messaging could see. Folding it
  into `AuthStack` would have meant Auth sending invitations; folding it into
  `SharedComputeStack` would have put three Lambdas inside "the three Fargate services".
  Naming the **egress boundary** turned out to be the useful thing: every function in
  that stack has no VPC attachment, and that absence is easier to keep true when it is
  the stack's stated purpose.

- **A Docker image, not a bundled zip.** `apps/email-sender` imports
  `@bmscore/notifications`, so a zip would have meant introducing esbuild as a second
  packaging mechanism beside the Docker one the other four apps already use. One image
  is deployed three times with different `CMD` handlers, so a template or logging change
  cannot reach one entry point and miss another. `deployable-packaging.test.ts` covers it
  for free.

- **The Cognito trigger sends directly instead of publishing.** It holds a _decrypted_
  one-time code; enqueuing would widen that code's exposure from one function's memory to
  a queue with four days of retention, for no gain. Recorded as §2.16 in `decisions.md`.

**Still needed before this sends anything real:** a Resend API key and a verified sending
domain, put into the `bmscore/<stage>/email/provider` secret. Until then the sender uses
the stub provider and logs what it would have sent — deliberately, so a stage is usable
before anybody has a mail account. `pnpm email:drain` renders queued mail locally without
sending, and `pnpm email:seed-templates` writes the shipped wording into the table so
there is something to edit.

---

## Stage 3 — Invitations and organisation members — **done**

- An `invitations` control-plane table: PK `organisation_id`, SK `invitation_id`, GSI on
  token hash and on invited email. Store a **hash** of the token, never the token.
- API: create, list, revoke and resend an invite; a public accept endpoint; and
  `GET`/`PUT`/`DELETE /api/organisations/:organisationId/members`.
  `memberships.listForOrganisation` already exists and is called by nothing.
- Accept flow in `apps/web` for both branches: a signed-in user joins directly; a new user
  registers first and the invite is consumed at PostConfirmation, where Stage 1 already put
  the hook.
- Ownership transfer, and a last-owner guard so an organisation cannot be orphaned.

**Roles do not change.** Still `owner`/`admin`/`member`, one total order. §4 rules out a
fourth role or a permission matrix, and nothing here needs one.

**Shipped.** Verified locally end to end: an invitation created through the API rendered
off ElasticMQ with a real link, the stored row held the digest of the emailed token and
not the token, and following the link in a browser produced a membership row and landed
on the new organisation's dashboard. The guards were exercised against the running API —
last owner cannot leave, cannot demote themselves, an admin cannot act on an owner, and a
transfer promotes before it demotes. `decisions.md` §2.17 and §2.18 record what now binds.

Three departures from the plan above:

- **The invite is consumed by the accept endpoint, not at PostConfirmation.** The plan
  put it in the trigger Stage 1 added. But that trigger _must_ swallow its own errors —
  Cognito treats a throwing PostConfirmation as a failed confirmation — so an invite that
  failed there would leave somebody registered, in no organisation, with a pending invite
  and no signal. The endpoint has to exist anyway to recover that, at which point the
  trigger would be a **second implementation of the same security-sensitive decision** in
  inline Lambda source with no bundler and no tests. So there is one implementation, and
  the web flow carries the token through registration instead: `?next=` rides from
  `/invite/:token` through register, verify-email and sign-in, and is honoured on the way
  back. `safeNext` moved out of `login/actions.ts` to be shared rather than copied four
  times, which is the only way an open-redirect guard stays one guard.

- **Ownership transfer is its own route, and `owner` is not assignable anywhere else.**
  `PUT .../members/:id` takes `admin` or `member`; an invitation cannot name `owner`
  either. One entrance means "how did this person become an owner?" has one answer. See
  §2.18 for the double-checked orphan guard and why the rollback goes the way it does.

- **The API gained the notifications queue.** Stage 2 wired `emailPublisher` into the
  context and noted that nothing published yet; invitations are the first caller, so
  `SharedComputeStack` now passes `NOTIFICATIONS_QUEUE_URL` and grants **send only** — the
  API must not be able to consume somebody's invitation off the queue. `APP_URL` came with
  it, because an invitation link cannot be derived from a request `Host` header.

**Not in this stage, deliberately.** There is no UI for sending or managing invitations:
Stage 4 owns `/settings` and lists Members as one of its tabs. The client methods it needs
(`listMembers`, `createInvitation`, `resendInvitation`, `revokeInvitation`,
`transferOwnership`) are written and typed, so that tab is a UI change and not an API one.

---

## Stage 4 — Organisation settings — **done**

A `/settings` route group under `(org)`, tabbed, folding in the headless backends.

| Tab            | Source                                                                                |
| -------------- | ------------------------------------------------------------------------------------- |
| General        | needs a new `PATCH /api/organisations/:organisationId` — renaming is impossible today |
| Members        | Stage 3 — routes and client methods existed; this tab is their UI                     |
| Workspaces     | existing rename and membership routes, no UI today                                    |
| Sharing        | existing `/organisations/:id/shares` routes, no UI today                              |
| Plan and usage | moved off `/account`; quota display arrives with Stage 9                              |
| Danger zone    | leave organisation                                                                    |

**Deleting an organisation is deliberately deferred.** It means tearing down a database, a
role and a bucket, and it belongs with the workspace-deletion question §5 already parks
rather than being answered as a side effect of a settings page.

Rename `/account` to user settings while here. Today that word means _organisation billing_,
and Stage 5 needs it for the person.

**Shipped.** `/settings` under `(org)`, six tabs, each a route rather than a panel — so
every one is a URL somebody can bookmark and reload, and opening Appearance does not
fetch the member list. Driven end to end in a browser: renaming propagated to the
header and the sidebar, an invitation sent from the Members tab appeared as pending with
resend and withdraw, workspace membership was edited, a share was granted with a
read+update ceiling, and typing the organisation's name into the danger zone produced
the last-owner refusal from the API rather than a disabled button with no explanation.

Three things worth knowing:

- **The collections list now returns `id`.** A share grant is addressed by collection id
  and the sharing UI has to name a table it did not arrive holding. `toView` in
  `routes/collections.ts` deliberately hides physical names; an id is not one of those,
  it survives a rename, and `POST /shares` re-resolves tenant and role before reading it
  — the same reasoning `WorkspaceSummary.id` already carries.

- **Every tab decides what to _offer_, never what is permitted.** A member opening
  Members or Sharing gets an explanation instead of a 403 page; the API re-verifies role
  on every call regardless of what was rendered.

- **`/account` stopped meaning organisation billing.** Plan and usage moved to
  `/settings/plan` unchanged; the organisation list moved to `/account/organisations`,
  because which organisations you belong to is a fact about _you_. The sidebar's
  "Account" item became "Settings"; the person is reached from the profile menu, where
  they already were.

**Deleting an organisation is still deferred**, and the danger zone now says so in the
product rather than only here.

---

## Stage 5 — User settings — **done**

- Profile: display name, avatar.
- Change email. Change password while signed in — Cognito `ChangePassword` with the caller's
  access token; only forgot-password exists today.
- MFA enrolment (Cognito TOTP).
- Sessions, and "sign out everywhere" via `GlobalSignOut`. `enableTokenRevocation` is already
  set, so this is wiring rather than infrastructure.
- Appearance: wire the existing unused `components/ui/color-mode.tsx`.
- Locale, timezone, date format and notification preferences, stored on the Stage 1
  projection.

> §3 already documents `DATE` being cast to text because node-postgres parses it at local
> midnight. A per-user timezone interacts with that directly. Read the trap before starting.

**Shipped.** `/account`, five tabs. The credential half — password, email change, TOTP
enrolment, sign out everywhere — extends `UserProfileClient`, so every one of those calls
is authorised by **the caller's own access token** and the task still holds no admin
power over the user pool. `GET /me/security` reads Cognito rather than the projection,
because `email_verified` and `mfa_enabled` are the two facts on that page that must not
be answered from a copy allowed to lag.

Four departures and one deferral:

- **The dev shim refuses rather than fakes.** Locally there is no Cognito, and a
  simulated "password changed" or a TOTP that accepts any code would teach somebody the
  page works when it has done nothing — the exact shape of the dev switch that failed
  open once already. `DevUserProfileClient` throws `ServiceUnavailableError` naming the
  operation, the security page renders and each control explains itself. `getProfile`
  still fakes cheerfully, because a wrong display name costs a rendered string.

- **`formatInstant` has named fallbacks, not environmental ones.** This was found by
  clicking: the preferences preview crashed the page with a hydration mismatch —
  "2 Mar 2026, 00:30" from the server against "Mar 2, 2026, 12:30 AM" from the browser —
  because `Intl` with no locale asks whatever runtime it is in. An absent preference now
  means `en-GB`/`UTC` explicitly. See §2.19.

- **Preferences are applied, not merely stored.** A `DisplayPreferencesProvider` in both
  shells feeds the leaf client components; Server Components format directly from the
  profile they already hold. Without this the projection would have gained a settings
  page and stayed write-only, which is what Stage 1 complained about.

- **`components/ui/color-mode.tsx` is finally imported by something.** `enableSystem`
  went on — with it off, choosing "match this device" would silently have meant light —
  and `ThemeSync` applies the stored choice to each browser, so the theme follows the
  account rather than one machine's `localStorage`.

- **Uploaded avatars are deferred, and the reason is infrastructure.** Every bucket this
  platform has belongs to one tenant, and a person belongs to several: a face in one
  organisation's bucket is reachable by that organisation's role and invisible from the
  others. A shared bucket is new infrastructure plus a decision about whether an avatar
  is public. Initials stand until that is decided deliberately.

`apps/web` also has its **first test project** — `src/lib/**` only, holding
`format.test.ts`. That does not close the standing risk below: it renders nothing and is
not a component harness. It exists because the calendar-date/instant split is a
correctness trap rather than a preference, and belongs in a test rather than in a
reviewer's head.

---

## Stage 6 — Onboarding — **done**

Today: register → verify → name an organisation → watch `provisioning-poller.tsx` spin for
several minutes → an empty dashboard.

- **Use the provisioning wait.** It is three to five minutes of a captive user and is
  currently a spinner — the cheapest onboarding real estate in the product.
- Setup checklist, invite-your-team step, template suggestion, optional sample data.
- First-run guidance through the existing `EmptyState` component rather than a new system.
- A "what's next" after a template installs.
- The invited user from Stage 3 needs their own first run, not the founder's.

**Shipped.** The checklist is **derived from real state, never stored** — "have you
invited anyone?" is answered by counting members and pending invitations, so nothing can
drift, there is no migration, and a step un-ticks itself if the thing it describes is
undone. It disappears when finished, because onboarding that stays on the dashboard
becomes furniture people stop seeing.

- **The provisioning wait now carries the invite step**, and only that step. Invitations
  are control-plane rows and Stage 3's routes resolve against observable rather than
  active statuses, so inviting genuinely works while Aurora comes up. The rest of the
  checklist is shown greyed, so the wait reads as progress rather than as nothing.
- **The invited user gets their own first run.** Somebody who joined and is in no
  workspace sees "waiting to be added to a workspace", not a founder's checklist telling
  them to install a template they cannot install.
- **A "what's next" card after a template installs**, with links into the tables and the
  automation — the previous ending was a card that said Installed and did not say where
  anything went.

**Optional sample data is deferred, and the reason is a side effect rather than effort.**
Seeding rows through `RecordEngine` stages an outbox event per record, which fires the
template's own automation triggers on install — so a template that ships sample data
would run its workflow against every sample row the moment somebody installs it. That
may be a nice demonstration or a surprising bill, and it is a decision rather than a
detail. Inserting rows _around_ the engine would mean re-implementing field mapping and
type coercion, which is worse.

---

## Stage 7 — Notification centre — **done**

In-app notifications and a bell in the shell, with preferences from Stage 5. Wire the events
that already exist and currently tell nobody: an approval parks in `core.approvals` with no
notification, a workflow run fails silently, a membership changes unannounced. Digest email
rides on Stage 2.

**Shipped.** All three events now tell somebody. `decisions.md` §2.21 records where the
rows live and why; the short version is the tenant database, which makes the bell
organisation-scoped — the same scope Activity and Approvals already have.

- **Migration `0009`, not `0008`.** Stage 8 was built first and took the number this
  document assigned it. Migrations are ordered by when they are written, not by stage.
- **A new package, `packages/inbox`.** Not `packages/notifications`: that one is email
  and is imported by `apps/email-sender`, a Lambda with no VPC attachment that cannot
  reach a tenant database at all.
- **Recipients are chosen per event, and narrowed deliberately.** An approval goes to the
  workspace's members; a failed run goes to its owners and admins only, because a
  notification nobody can act on is the fastest way to teach people to stop reading the
  bell. Organisation owners are _not_ copied on every approval in every department.
- **The bell does not poll**, and §2.21 says why.
- **Digest email is not built.** Stage 2 carries it, the preference exists from Stage 5,
  and nothing sends one — the preferences page says so rather than implying otherwise.

---

## Stage 8 — Trash and restore — **done**

The largest backend risk here. Schedule it where it can have attention.

- Soft delete (`deleted_at`) for records, collections and fields; migration `0008`.
- Touches `record-engine.ts`, `query-builder.ts` and `schema-manager.ts` — every read path
  gains a predicate. This is exactly the class of change §3 warns about: a shared column list
  used by both a single-table query and a joined one must be table-qualified, or the join is
  untested by construction and fails at run time inside the worker.
- Trash UI, restore, and a purge sweep in the worker's existing job runner.
- Field soft-delete is the subtle one: the column must survive the tombstone, so "delete" and
  "drop" stop being the same operation.

**Shipped.** Migration `0008`, applied and **reversed and re-applied** against a real
tenant database before a line of code was written against it. `decisions.md` §2.20
records what now binds.

The warning above was right, and the trap fired twice:

- **`loadCollections` was the shared column list.** It had two forms, the second produced
  from the first by a _string replacement on the JOIN line_, which soft delete broke
  outright. Worse, the obvious fix is wrong: putting `f.deleted_at IS NULL` in the
  `WHERE` of a `LEFT JOIN` makes a collection whose only field is deleted **vanish from
  metadata entirely**, silently, with its table still sitting there. It belongs in the
  JOIN condition. Recorded as a trap in §3.
- **A second one the roadmap did not predict:** restoring a collection matched its fields
  by `deleted_at`, and the timestamp round-tripped through a JavaScript `Date` lost its
  microseconds, so the match found nothing. Caught by a test asserting the fields came
  back. Also in §3.

Two scope decisions:

- **The purge sweep does records only.** `purgeCollection` and `purgeField` exist and are
  tested, and are deliberately not called by the timer or reachable over HTTP — dropping
  a customer's table is DDL under an ACCESS EXCLUSIVE lock, and belongs to an operator
  with a person behind it. Tombstoned tables cost storage until then.
- **There is no "delete forever" button anywhere**, and the trash says so rather than
  leaving somebody to discover it.

---

## Stage 9 — Audit viewer, usage and limits — **done**

- A read side for `core.audit_events`, which has existed since migration `0001` and was
  workspace-scoped by `0006`. Purely additive — the writes are already transactional.
- An organisation security-log page, named so it does not collide with `/activity`, which
  already means _workflow runs_.
- `TenantExecutionPolicy`, carried unimplemented from Phase 3 through every phase since.
  Until it exists, quota bars have nothing true to display.

**Shipped.** `core.audit_events` finally has a reader — purely additive, no migration —
behind `/settings/security-log`, named so it does not collide with `/activity`. Keyset
pagination rather than `OFFSET`, and every read carries the workspace predicate §1.11
requires.

**`TenantExecutionPolicy` is implemented**, and the interesting part is that it needed no
new infrastructure: every run is recorded in the tenant's _own_ database, so an advisory
lock in the same transaction as the insert is a strict per-tenant limit however many
tasks are running. No Redis, no semaphore. `decisions.md` §2.22 records it and the three
consequences that follow.

Quota bars now display something true, which is what §5 said they could not.

---

## Stage 10 — Import and export — **done**

CSV import into a collection; CSV and JSON export; an organisation-wide data export that also
serves Stage 12. Nothing in the codebase touches CSV today, in either direction.

**Shipped.** A hand-written RFC 4180 parser and serialiser in `packages/records`, with a
test file beside it covering every rule — quoted commas, doubled quotes, embedded
newlines, CRLF, Excel's BOM, ragged rows, no type inference. That trade only holds while
the tests do, which is why they are not optional: seventy lines plus tests is a smaller
liability than a dependency tree in three Docker images.

- **Import goes through `RecordEngine`, never around it.** A bulk INSERT would bypass type
  coercion, required-field checks, the audit event and the outbox event — a way to write
  a row a normal write could not. So an import is N ordinary creates, bounded at 1,000.
  **Every one fires `record.created` triggers**, which is correct and is said out loud.
- **Two calls: preview, then commit.** The preview reports every bad cell with row and
  column numbers matching a spreadsheet. One call would mean discovering on row 812 that
  a column is unparseable, after 811 records exist.
- **Export pages rather than asking for 5,000 at once** — caught in the walkthrough, where
  `ListQuerySchema`'s 200-row cap rejected it. The guard was right; the fix was to walk
  the cursor.

---

## Stage 11 — Shell and support — **done**

- **Make the shell responsive.** `app-sidebar.tsx` is a fixed-width sticky flex column with
  no breakpoint and no drawer. Add a mobile drawer and hamburger, and let a person collapse
  the rail — collapse is currently decided by the route, not by them.
- A command palette as a navigation entry point. _Search over records is a data feature and
  is deliberately outside this roadmap._
- Help menu, keyboard-shortcuts dialog, changelog, and a skip link — `AppMain` already sets
  `id="main"` and nothing targets it.

**Shipped.** All of it: a mobile drawer and hamburger, a person-controlled collapse, a
command palette on ⌘K, a help menu with a shortcuts dialog, and the skip link that
`id="main"` has been waiting for.

- **Collapse is `localStorage`, unlike the theme.** Stage 5 put the theme on the account
  so it follows a person between browsers; a collapsed rail is a response to the screen in
  front of you, and syncing it would collapse a 32-inch monitor to match a laptop.
- **`AppSidebar` became a Client Component**, and the collapse state reaches it through a
  context. The first attempt passed `sidebar={(collapsed) => …}` — a **function** from a
  Server Component to a Client one, which React refuses. Caught by clicking; recorded on
  `sidebar-collapse.tsx`.
- **The palette is navigation only.** Search over records is a data feature and stays
  outside this roadmap; a weak version of it inside a navigation widget would make the
  good version harder to add.

---

## Stage 12 — Legal and compliance — **done**

Terms acceptance record, cookie consent, GDPR export (Stage 10) and erasure, DPA, retention
settings. These usually surface as blockers on a first enterprise deal rather than before one.

**Shipped.** Terms acceptance is recorded **against a version**, so changing one string
re-prompts everybody with no migration and no flag to reset. Cookie consent is a
tri-state: absent means never asked, `false` means asked and declined — a banner that
cannot tell those apart re-asks the person who already said no. Both live in `compliance`
on the profile rather than in `preferences`, because `PATCH /me` replaces preferences
wholesale and would erase an acceptance.

The GDPR export is Stage 10's organisation-wide export. **Erasure is a plan, not an
executor**, and §2.25 records the conflict it resolves: the audit trail is pseudonymised
rather than deleted, because deleting it destroys the record that proves what happened to
_other people's_ data. `/legal/privacy` describes all of this from the architecture rather
than from a template.

**Two things are deliberately not built, and neither is effort:**

- **A DPA.** It is a contract with liability, sub-processors and jurisdiction in it, and
  has to be drafted by somebody qualified to sign it. A plausible-looking placeholder
  would be more dangerous than an obvious one, because somebody would rely on it. The
  terms page says so rather than inventing text.
- **The erasure executor.** It touches every tenant database a person ever belonged to,
  which is cross-organisation authority — see [`operator-console.md`](./operator-console.md).

---

## Stage 13 — Platform hardening — **done**

- `apps/api/src/app.ts` registers CORS, auth, error handling and routes, and nothing else.
  Add rate limiting (per tenant and per user), security headers, and per-route body caps
  above Fastify's 1 MB default.
- API keys and personal access tokens. There is no programmatic access at all today — every
  call needs an interactive Cognito session.
- An OpenAPI spec.
- i18n scaffolding, per-organisation feature flags, branding.
- **An operator console is a decision, not a feature.** §2.11 declines to invent a
  platform-operator identity as a side effect of a placement feature, and supporting real
  customers will force the question. Read §2.11 before designing anything here.

**Shipped.** Rate limiting, security headers and body caps (256 KB by default, 8 MB on the
one route that carries a file); API keys with the invitation-token design and a scannable
prefix; per-organisation feature flags and branding on the organisation row.

- **The rate limiter is per task**, so a tenant's real limit is task-count × the
  configured number. Stated rather than hidden — §2.23 says why a shared store is not
  worth a round trip on every request in the platform.
- **A key acts as its creator and may not manage credentials or membership** (§2.24).
  `rejectApiKey` is a `preHandler`, so the restriction is visible in the route definition.
  Verified by driving it: a key reads records and is refused on members, invitations and
  key creation.

**Two are deliberately not built:**

- **The operator console.** The roadmap said it is a decision, and it is:
  [`operator-console.md`](./operator-console.md) states the question, the three options
  with what each costs, the recommendation, and — most usefully — what must not happen
  by accident. Nothing was built, which is the point.
- **An OpenAPI spec, and i18n scaffolding.** Both are real work rather than decisions, and
  both were left rather than half-done. The spec wants either a generator wired into the
  route definitions or a hand-written document that will drift from them within a month;
  choosing between those is worth a session, not a footnote. i18n scaffolding without a
  second locale is a wrapper that proves nothing.

---

# UI structural refactor — Stages A to D

`apps/web` worked and read as several unrelated CRUD screens. Three structural faults:
the product hierarchy was invisible, there was no design system, and the three tools were
pages that happened to contain editors rather than editors.

Four stages, one per session, in this order — each depends on the one before it.
Loading, empty and error states belong to the stage that touches the surface, not to a
pass at the end.

**Two rulings that shaped all four.** _Architecture over mock-up_: where the intended
design asks for something the platform does not support, the platform wins and the item
is dropped or reduced to an honest placeholder. And _no API changes_: this is UI work, so
anything needing a new field is filed in `decisions.md` §5 rather than smuggled in.

## Stage A — Shell, design system and a component harness — **done**

- `src/theme/` — tokens, semantic tokens, recipes, slot recipes, navy as the default
  `colorPalette`; `provider.tsx` stops being a generated snippet.
- Move `app/(workspace)/w/**` under `app/(org)/` so the organisation rail persists, and
  give the dashboard pages their own gutter in `app/(org)/(dashboard)/`. No URL changes.
- `WorkspaceHeader` (breadcrumb, Share, overflow) and `WorkspaceNav` (Data / Automations /
  AI). Trash moves into the overflow — it is not a fourth tool.
- Shared editor primitives: `EditorSurface`, `EditorHeader`, `InspectorPanel`,
  `LoadingSurface`, `ErrorSurface`, `NavigationItem`, `ToolbarButton`.
- Widen the `web` vitest project to `jsdom` + Testing Library.

**Shipped**, and recorded in [`decisions.md`](./decisions.md) §2.26. Three things worth
carrying forward:

- **`apps/web` had never been typechecked.** It is absent from the root `tsconfig.json`
  references, so `pnpm typecheck` skipped it and three type errors had accumulated. Fixed,
  and the root script now runs it.
- **The semantic-token merge is a trap** — see §2.26. An override written `{ base, _dark }`
  loses to Chakra's `_light` and silently does nothing.
- **Driving it found the one defect the gates could not.** The wordmark rendered unchanged
  into the 3.25rem rail, which wraps it rather than shrinking it; only obvious once the
  rail became persistent. It has a regression test now — written after the browser found
  it, which is the standing entry in `decisions.md` §5 restating itself.

## Stage B — Data — **done**

An Airtable-shaped data workspace: the tables as a left list rather than a tab strip, a
denser grid with real column types, and view controls that read as a toolbar.

**Shipped.** `data/layout.tsx` holds the table list, so switching table replaces only the
grid and `loading.tsx` beside it means "the records are loading" rather than "you are
leaving Data". `resolveCollections` dedupes the list the layout and the page both need.
The grid shows each column's type in its header, renders selects as coloured pills, people
as initials, checkboxes as boxes and links as chips, and pins the row action to the right
edge. `ViewToolbar` replaces the always-open filter form with a Filter button carrying its
own count, and adds a Sort menu — whose "Clear sort" is the first caller `withoutSort` has
ever had.

Four things worth carrying forward:

- **An object literal exported from a `'use client'` module breaks across the RSC
  boundary.** `export const EditorSurface = { Root, … }` gave every page
  "Element type is invalid… got: undefined". The parts are exported individually and
  assembled with `export * as` in the barrel, which is how Chakra ships `Dialog.Root`.
  Recorded in `decisions.md` §2.26.
- **`truncate` does nothing to an inline box.** Long text ignored the cell's `maxWidth`
  and painted over the columns beside it. The renderer needs `display: block` _and_ the
  cell needs `overflow: hidden`; either alone is not enough.
- **An empty state inside a `colSpan` cell is centred on the table, not the viewport** —
  with fifteen columns the sentence sat off the right of the screen. It lives outside the
  table now.
- **Select colours are derived, never semantic.** `lib/select-tone.ts` hashes the choice
  text, because the backend stores no colour and mapping "critical" to red would work for
  English operations vocabulary and quietly fail for anything else.

**Not done, deliberately:** "shared from X" and owner-only schema actions. `decisions.md`
§5 records why the browser cannot tell an owned collection from a shared one, and closing
that is an API change.

## Stage C — Automations — **done**

**The plan said three panes with a docked inspector and a step library. That was
overruled, and the instruction was right.** The floating properties panel stays floating,
and steps are still added from a dropdown on the edge's `+`.

The reason is worth recording, because the original plan copied a shape without checking
what it was for: a step library exists so you can _drag_ a step somewhere, and the `+` is
already **on the edge you are inserting into**. The menu therefore knows where the step
goes and there is nothing to aim at — a library would have moved that decision into a drag
whose drop target is the thing the `+` was standing for. And a docked inspector takes a
third of the width from a graph permanently, which is what the floating panel was
introduced to stop.

**Shipped.** `automations/layout.tsx` holds the list, matching Data. The canvas sits in an
`EditorSurface`, `PublishBadge` replaces the three-chip pile-up, and the dropdown is
grouped Data / AI / Logic / People from `STEP_CATEGORY_OF` — the same mapping that colours
the node accents, so a step cannot be filed under one heading and drawn in another's
colour.

Three things worth carrying forward:

- **A node now shows names, not keys.** It read `Ask an agent / maintenance_coordinator`
  — the definition's storage format on screen. `lib/workflow-summary.ts` resolves keys
  against lists the builder already holds, and renders what a step still _needs_ as a
  state rather than as grey text.
- **The floating panel bug is fixed at its cause.** It read `window.innerWidth`, got `0`
  before layout, and `Math.max(16, …)` pinned it over the sidebar permanently — because
  `defaultPosition` is read once when the machine initialises. It measures the canvas
  element now, with a `ResizeObserver` retrying until a non-zero width appears.
- **A `<button>` inherits `buttontext`, not the page's colour.** The `workflowNode` recipe
  had no explicit `color`, which looked deliberate in light mode and made every node's own
  name vanish in dark. Found by toggling the theme in a browser; the harness cannot catch
  it, because `vitest.config.ts` deliberately runs with `css: false`.

**Failed runs** are no longer a red chip in a row of chips. `RunStrip` promotes the most
recent failure out of the row and shows its error in full with a link to the run — a
status hides the one thing the person needs, which is the reason.

## Stage D — AI, then the responsive and regression sweep — **done**

**Shipped.** Chat and configuration are side by side in a Chakra `Splitter` — no second
split-pane library — because the loop this screen exists for is _edit, test, edit, test_
and chat used to be a tab, which made every iteration a context switch. Five tabs replace
the flat settings list, grouped by the question each answers rather than by which API
resource the field belongs to.

The access matrix now reads View / Add / Edit / Delete. **The payload is unchanged** —
`lib/agent-access.ts` holds a one-way mapping so a label can never reach the wire — and
the grid is summarised back as sentences, grouped by verb, because the question people
actually have of thirty-two checkboxes is "wait, what can it delete?".

**Knowledge and Channels are honest placeholders**, as planned: no provider is named that
cannot be connected. The publish state is `PublishBadge`, shared with Automations; there
is still no version-history endpoint and none was invented.

Four things worth carrying forward:

- **The stream cannot say _why_ a tool failed.** `tool_result` is `{ name, ok }` — no
  reason, no code. The mock-up's "This agent does not have permission to view Invoices"
  is therefore not something the UI can honestly produce, so the failure hint points at
  Access as a _possibility_ rather than asserting a diagnosis the wire does not carry.
- **The SSE contract moved to `lib/agent-stream.ts`.** It is the one part of the chat with
  a contract rather than a layout — five event types, partial frames split across network
  chunks, and a rule that an unknown type is dropped rather than rendered. None of it can
  be checked locally, because the model call needs AWS credentials the dev environment
  does not have, so a tool call never happens here. Extracting it is what let the harness
  cover it.
- **Responsive `display` is the wrong tool when the branches are different components.**
  It renders both — mounting the tool list twice and hiding one — and is invisible to
  jsdom, which does not evaluate media queries in `getComputedStyle`, so the component
  cannot be tested at all. `components/use-media-query.ts` renders one branch and is
  shared by `ToolSidebar` and the agent editor.
- **A slot needs its provider wherever it renders.** Moving the tool list into a drawer
  without an `InspectorPanel.Root` inside threw `useInspectorPanelStyles returned is
'undefined'` — the same class of failure as the `'use client'` namespace trap in §2.26.

**The responsive pass.** `ToolSidebar` is the single fix for all three tools: 15rem of
list on a 375px screen left about 135px for the grid, canvas or instructions box — three
panes shrunk until none works. Below `md` the list is _moved_, not narrowed: the same
children, in a drawer, behind a row that names the section. The agent editor drops its
split for two local modes below `lg` for the same reason.

**Known limitation, not a defect:** the automations properties panel floats, by explicit
instruction, and on a 375px screen a floating panel covers most of the canvas. It closes
and minimises, so it is workable rather than broken — but a phone is not where a workflow
graph gets edited.

---

# Channels and connectors — Stages 14 to 16

Three placeholders said the same thing: the test chat was the only way to reach an agent,
there was no integration subsystem anywhere, and `WhatsApp` sat in the non-goals list. All
three are now closed.

The whole of it rests on one property, and it is worth stating before the stages:
**no process holds both a route to the internet and a route to tenant data** (§1.9, §2.28).
The tier that reads messages from the public has zero egress; the tier with egress has no
database.

## Stage 14 — The egress subnet, the egress service, and Xero — **done**

**Shipped.** One NAT gateway and a third `PRIVATE_WITH_EGRESS` subnet group holding
`apps/egress` alone; `packages/connectors` with the Xero adapter as its reference
implementation; the third agent permission axis (`core.agent_connector_permissions`,
migration `0010`) with its route, its `AgentDetail` field and its web client method; and the
egress audit that had been recorded as done twice and did not exist.

- **The riskiest step was verified rather than trusted.** Appending a subnet group could in
  principle renumber the existing ones, and a subnet replacement on a VPC holding live
  tenant Aurora clusters is unrecoverable. The network template was synthesised at `HEAD`
  and again with the change, and the two diffed: every existing subnet identical by logical
  id and CIDR, every route table and association unchanged, and the isolated subnets still
  carrying no routes at all.
- **The audit has teeth, and that was checked too.** Three deliberate defects — egress given
  `appSecurityGroup`, the private group switched to `PRIVATE_WITH_EGRESS`, and
  `egressSecurityGroup` admitted to the tenant database — each made it fail, and each was
  reverted. A test that cannot fail is what this stage was correcting.
- **The workflow permission axis was closed at the same time.** `setWorkflowPermissions` had
  a writer, a reader and an exported schema and **no HTTP route** since Phase 4, so the only
  way to grant a workflow was to install a template and the resulting grant could not be
  seen or revoked through the product. Both axes now ship with route, type and client
  method.

**One deliberate scope call.** The plan named Sage, Pastel, bank feeds and payroll for Stage 16. Sage Accounting was implemented (documented OAuth2 REST API). The other three were not,
and the reason is worth recording rather than leaving as a gap: "bank feed" and "payroll"
are categories, not products, and Pastel is several products under one name. Writing
adapters against endpoint shapes nobody has verified would produce four files that look
finished and are guesses — which is the exact failure this stage spent its time correcting
elsewhere. Each needs a named provider and a sandbox credential before it is more than
speculation; the interface is proven and each is then one file.

## Stage 15 — WhatsApp, on a channel abstraction — **done**

**Shipped.** `apps/ingress` behind the existing ALB on `/webhooks/*`; `packages/channels`
with WhatsApp shipped and Slack and Telegram written, tested and explicitly not shipped; the
`ChannelMessage` queue variant; migration `0011`; `handleChannelMessage` in the worker; and
the Channels tab, which stopped being a placeholder.

- **The abstraction was proven, not asserted.** All three adapters were written against the
  interface at once. Every method exists because the three providers genuinely differ —
  Meta signs the raw body with no timestamp, Slack signs `v0:{ts}:{body}` and needs a replay
  window, Telegram signs nothing and compares a token; Meta verifies over GET, Slack over
  POST, Telegram not at all. None of the three needed a "not applicable" escape hatch.
- **Slack and Telegram cannot be switched on.** `resolveAllowedChannels` refuses to
  allowlist an adapter whose descriptor says `available: false`, with a message saying why:
  neither has been driven against a real account, and a signature check is precisely what a
  stub cannot prove. The UI says the same thing in words rather than greying a control out.
- **Every refusal happens before an agent run starts**, which is what makes a public channel
  affordable: unpublished channel, duplicate message, sender over the rate limit, and
  unenrolled sender on a `linked` channel are each checked first, and the worker suite
  asserts the agent spy never ran for any of them.

## Stage 16 — Sage and the MCP client — **done**

**Shipped.** The Sage Accounting adapter; the MCP client in `apps/egress` (`initialize`,
`tools/list`, `tools/call` over Streamable HTTP); migration `0012` for
`core.mcp_servers` / `core.mcp_tools` / `core.agent_mcp_permissions`, in the **tenant**
database; and `integrations/page.tsx`, which stopped being a blank.

- **MCP needed no special architecture in the end.** The original difficulty was that a
  session is long-lived and nothing in the platform could hold one. `apps/egress` is an
  ordinary long-lived service with real network access, so the answer is an HTTP client in a
  service that already exists.
- **Two cheap properties do the security work.** Grants are per tool, never per server — a
  server adding `delete_all_invoices` tomorrow inherits nothing. And grants are pinned to the
  approved `input_schema_hash`: a refresh that finds the same tool name with a different
  schema does not carry the grant over, and the tool goes dark until re-approved. That is
  deny-by-default applied to a resource a third party can redefine between two runs, and it
  is what replaces the collection check the record tools rely on.
- **The `z.record` trap turned out to be already fixed, and the comment was the defect.**
  `recordValuesArg` carried a docstring claiming the schema was "restated as an explicit
  `additionalProperties` object" while returning `z.record(...)`, which read as an unmade
  fix. The emitted schema was checked: declaring the value type produces exactly that
  explicit form. The obvious "correction" — taking a JSON string instead — was written,
  failed the existing suite, and was reverted, because it would have made the model
  construct JSON by hand to satisfy a problem that did not exist. §3 records the resolution.

---

## Documentation that moves with the code

- ~~§2.1 claims zero egress. Still true of the VPC after Stage 2, but it needs the footnote
  that one out-of-VPC function talks to Resend.~~ Footnote added, and §2.15/§2.16 record
  the queue boundary and the `CustomEmailSender` trap.
- ~~§4's non-goals list contains "visual workflow canvas", which now exists as
  `automations/flow-canvas.tsx`. Correct it, or the list stops being trustworthy.~~
  Corrected, with the reason it moved rather than a silent deletion.
- §4 also excludes Redis. Stage 9 is the case that would have justified it and did not
  need it — §2.22 says why — so the exclusion is now load-bearing rather than a default.
- ~~§4's non-goals list contains "WhatsApp", which Stage 15 builds.~~ Corrected, with the
  reason it moved: what was excluded was a channel _product_ with its own identity and
  permission model, and what was built is one adapter whose messages carry neither. The
  distinction is §2.29's, and the exclusion still binds the thing it was aimed at.
- ~~§1.9 says "there is no NAT gateway and nothing needs one", which Stage 14 makes false.~~
  Rewritten to the property that is actually load-bearing and is now stronger: no process
  holds both a route to the internet and a route to tenant data. §2.15's factual error about
  what a NAT grants is corrected in place rather than quietly replaced.
- §5 "Still open" overlaps this roadmap. Each stage deletes the entries it closes.

---

## Verification

Every stage, before it is called done:

```bash
pnpm typecheck && pnpm lint && pnpm test
pnpm infra:synth          # any stage touching infra/cdk
```

- **Stages 1–7 and 9–13 are UI-bearing.** Bring the app up with
  `pnpm dev:up && pnpm dev:seed-tenant` and drive it. §5 notes that both defects which
  shipped in `apps/web` were caught by clicking rather than by any gate; that is still true,
  because the web app has no component or end-to-end tests.
- ~~**Stage 1 needs a second seeded user** to mean anything.~~ Done: each fixture
  organisation now has a named owner and a named colleague, both with projection rows and
  both issued a dev token.
- ~~**Stage 2** verifies locally against ElasticMQ with a stubbed sender, and on AWS by
  confirming `natGateways: 0` still holds in the synthesised template.~~ Done, both:
  `pnpm email:drain` is the local consumer, and the templates were read by hand. **The
  "egress audit" this line used to claim did not exist** — see the correction under Stage 2
  — and Stage 14 wrote it: `infra/cdk/test/egress.test.ts`, collected by `pnpm test` now
  that the root `vitest.config.ts` globs `infra/*` as well.
- **Stage 3's local walkthrough needs `NOTIFICATIONS_QUEUE_URL` and `APP_URL` in
  `apps/api/.env`**, or the invitation is delivered in process and its link points at the
  wrong port. With both set, `pnpm email:drain --once` prints the real link and following
  it in a browser is the whole flow. There is still no UI for _sending_ one — that is
  Stage 4 — so creating the invitation is a `curl` against the running API.
- **Stages 4 and 5 need a second organisation member and a second workspace** to mean
  anything — the seed provides both. The security tab is the exception: passwords, email
  changes and TOTP need a real user pool, and the dev shim refuses them by design, so
  that half is proven on AWS or not at all.
- ~~**Stage 8** must run its migration against real PostgreSQL. Tests run real DDL on
  purpose; a mocked pool would prove nothing here.~~ Done, and it earned its place: `0008`
  was applied, reversed and re-applied against a real tenant database before any code was
  written against it, and both traps §3 now records were found by tests running real DDL.
- **Stages 6 and 7 need the seeded fixtures to mean anything.** The checklist is derived
  from real state, so a fully seeded tenant correctly shows nothing — clear a display name
  to see it. The bell needs rows: an approval that parks or a run that fails will produce
  them, or insert one directly against `core.notifications`.

- **Stages 9 to 13 were driven, not only tested.** The security log was read after
  deleting a record; a CSV was imported through the preview and the two rows deleted
  afterwards; the palette, drawer, collapse, consent banner and terms gate were each
  clicked; an API key was minted, used to read records, refused on members and then
  revoked. Two of the session's defects — a function passed across the RSC boundary, and
  an export asking for more rows than `ListQuerySchema` allows — were found this way and
  by nothing else, which is the entry below still standing.
- **Stage 13's rate limiter cannot be verified locally in a way that means anything.**
  One dev API task is one bucket; the multiplication §2.23 describes only appears with
  the fleet. What was verified locally is that the limiter refuses, and that the headers
  and body caps apply.

**Standing risk, and what Stage 4 did about it.** `apps/web` still has no component or
end-to-end tests, and this roadmap is mostly `apps/web`. Stages 4 and 5 added a `web`
vitest project covering `src/lib` only — pure functions, no rendering — which is where
the calendar-date trap now lives. **A Playwright harness was not added**, so this entry
stands rather than being struck through.

That was a scope call, not an oversight, and it is worth naming: the two stages were
taken together and already touch every settings surface plus the two app shells. The
argument for Playwright is unchanged and now stronger — the settings tabs are exactly the
kind of thing that breaks silently, and Stage 5's hydration mismatch was caught by a
person clicking. Stage 6 or 7 is the next honest moment.

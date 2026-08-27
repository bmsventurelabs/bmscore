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

The evidence, all of it current:

| Observation                                                                                                                                                                        | Where                                                |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| **Nobody can join an organisation.** `memberships.put` is called from exactly two places: organisation creation, and the dev seed.                                                 | `create-organisation.ts:143`                         |
| **There is no user profile anywhere.** The signed-in email lives in a cookie _because no API route returns the caller's own profile_. No `GET /me`, no display name, no directory. | `session.ts:35`                                      |
| Consequently the `user` field type renders a raw Cognito `sub`, and every audit row, approval decision and member list is unrenderable as a person.                                | `cell-value.tsx:68`                                  |
| **An organisation cannot be renamed.** `organisations.ts` has no `PATCH`.                                                                                                          | `apps/api/src/routes/organisations.ts`               |
| **The audit trail is write-only.** Written transactionally, read by nothing.                                                                                                       | `core.audit_events`, `packages/records/src/audit.ts` |
| **Every delete is a hard delete.** Recovery means an operator restoring the whole tenant — and on a shared cluster, its neighbours too.                                            | `record-engine.ts:326`                               |
| **The theme toggle is built and imported by nothing.**                                                                                                                             | `components/ui/color-mode.tsx`                       |
| **The shell is desktop-only by construction** — a fixed-width sticky column, no breakpoint, no drawer.                                                                             | `app-sidebar.tsx`                                    |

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

`network-stack.ts` sets `natGateways: 0`, and api, web and worker all run
`PRIVATE_ISOLATED` with `assignPublicIp: false`. **No task in this platform can reach
`api.resend.com`**, and that is deliberate — §2.1 chose Bedrock over OpenRouter precisely to
avoid a NAT gateway.

So the boundary is a queue. VPC tasks publish an email job to a new standard SQS queue (the
SQS interface endpoint already exists); a Lambda deployed **outside the VPC** consumes it and
calls Resend. `natGateways` stays `0`, every VPC task keeps zero egress, and §1.9 is
untouched because the sender has no VPC attachment at all.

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

## Stage 1 — Identity foundation

Everything below blocks on being able to name a person. Do this first.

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

---

## Stage 2 — Email delivery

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

---

## Stage 3 — Invitations and organisation members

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

---

## Stage 4 — Organisation settings

A `/settings` route group under `(org)`, tabbed, folding in the headless backends.

| Tab            | Source                                                                                |
| -------------- | ------------------------------------------------------------------------------------- |
| General        | needs a new `PATCH /api/organisations/:organisationId` — renaming is impossible today |
| Members        | Stage 3                                                                               |
| Workspaces     | existing rename and membership routes, no UI today                                    |
| Sharing        | existing `/organisations/:id/shares` routes, no UI today                              |
| Plan and usage | moved off `/account`; quota display arrives with Stage 9                              |
| Danger zone    | leave organisation                                                                    |

**Deleting an organisation is deliberately deferred.** It means tearing down a database, a
role and a bucket, and it belongs with the workspace-deletion question §5 already parks
rather than being answered as a side effect of a settings page.

Rename `/account` to user settings while here. Today that word means _organisation billing_,
and Stage 5 needs it for the person.

---

## Stage 5 — User settings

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

---

## Stage 6 — Onboarding

Today: register → verify → name an organisation → watch `provisioning-poller.tsx` spin for
several minutes → an empty dashboard.

- **Use the provisioning wait.** It is three to five minutes of a captive user and is
  currently a spinner — the cheapest onboarding real estate in the product.
- Setup checklist, invite-your-team step, template suggestion, optional sample data.
- First-run guidance through the existing `EmptyState` component rather than a new system.
- A "what's next" after a template installs.
- The invited user from Stage 3 needs their own first run, not the founder's.

---

## Stage 7 — Notification centre

In-app notifications and a bell in the shell, with preferences from Stage 5. Wire the events
that already exist and currently tell nobody: an approval parks in `core.approvals` with no
notification, a workflow run fails silently, a membership changes unannounced. Digest email
rides on Stage 2.

---

## Stage 8 — Trash and restore

The largest backend risk here. Schedule it where it can have attention.

- Soft delete (`deleted_at`) for records, collections and fields; migration `0008`.
- Touches `record-engine.ts`, `query-builder.ts` and `schema-manager.ts` — every read path
  gains a predicate. This is exactly the class of change §3 warns about: a shared column list
  used by both a single-table query and a joined one must be table-qualified, or the join is
  untested by construction and fails at run time inside the worker.
- Trash UI, restore, and a purge sweep in the worker's existing job runner.
- Field soft-delete is the subtle one: the column must survive the tombstone, so "delete" and
  "drop" stop being the same operation.

---

## Stage 9 — Audit viewer, usage and limits

- A read side for `core.audit_events`, which has existed since migration `0001` and was
  workspace-scoped by `0006`. Purely additive — the writes are already transactional.
- An organisation security-log page, named so it does not collide with `/activity`, which
  already means _workflow runs_.
- `TenantExecutionPolicy`, carried unimplemented from Phase 3 through every phase since.
  Until it exists, quota bars have nothing true to display.

---

## Stage 10 — Import and export

CSV import into a collection; CSV and JSON export; an organisation-wide data export that also
serves Stage 12. Nothing in the codebase touches CSV today, in either direction.

---

## Stage 11 — Shell and support

- **Make the shell responsive.** `app-sidebar.tsx` is a fixed-width sticky flex column with
  no breakpoint and no drawer. Add a mobile drawer and hamburger, and let a person collapse
  the rail — collapse is currently decided by the route, not by them.
- A command palette as a navigation entry point. _Search over records is a data feature and
  is deliberately outside this roadmap._
- Help menu, keyboard-shortcuts dialog, changelog, and a skip link — `AppMain` already sets
  `id="main"` and nothing targets it.

---

## Stage 12 — Legal and compliance

Terms acceptance record, cookie consent, GDPR export (Stage 10) and erasure, DPA, retention
settings. These usually surface as blockers on a first enterprise deal rather than before one.

---

## Stage 13 — Platform hardening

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

---

## Documentation that moves with the code

- §2.1 claims zero egress. Still true of the VPC after Stage 2, but it needs the footnote
  that one out-of-VPC function talks to Resend.
- §4's non-goals list contains "visual workflow canvas", which now exists as
  `automations/flow-canvas.tsx`. Correct it, or the list stops being trustworthy.
- §5 "Still open" overlaps this roadmap. Each stage deletes the entries it closes.

---

## Verification

Every stage, before it is called done:

```bash
pnpm typecheck && pnpm lint && pnpm test
pnpm infra:synth          # any stage touching infra/cdk
```

- **Stages 1–7 and 11 are UI-bearing.** Bring the app up with
  `pnpm dev:up && pnpm dev:seed-tenant` and drive it. §5 notes that both defects which
  shipped in `apps/web` were caught by clicking rather than by any gate; that is still true,
  because the web app has no component or end-to-end tests.
- **Stage 1 needs a second seeded user** to mean anything. Extend
  `scripts/dev-seed-tenant.ts` rather than testing single-user.
- **Stage 2** verifies locally against ElasticMQ with a stubbed sender, and on AWS by
  confirming `natGateways: 0` still holds in the synthesised template.
- **Stage 8** must run its migration against real PostgreSQL. Tests run real DDL on purpose;
  a mocked pool would prove nothing here.

**Standing risk.** `apps/web` has no component or end-to-end tests, and this roadmap is
mostly `apps/web`. Stage 4 is the moment to add a Playwright harness — the first multi-tab
settings surface is where the setup starts paying for itself.

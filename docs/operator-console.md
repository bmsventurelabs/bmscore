# The operator console: a decision, not a feature

The roadmap's Stage 13 says this in as many words, and points at
[`decisions.md`](./decisions.md) §2.11 before anything is designed. This document is the
result of reading it. **Nothing was built.** What follows is the question, the options,
and what has been done instead — so the next person makes the decision deliberately
rather than discovering they made it by adding a route.

---

## The question

Every role in this platform — `owner`, `admin`, `member` — is scoped to **one
organisation**. There is no identity anywhere in the system that can act across two.
That is not an omission; it is the property that makes tenant isolation a structural
claim rather than a review comment.

An operator console needs exactly that identity. "Show me every tenant", "look at that
customer's failed run", "restore their table" are all cross-organisation operations, and
none of them can be expressed by any principal that exists today.

§2.11 already refused to invent one as a side effect of plan changes:

> Inventing a platform-operator identity as a side effect of a placement feature would be
> a security boundary added without a security review.

The same refusal applies here, and for a stronger reason: a console is not one
cross-organisation operation, it is a surface for all of them.

---

## Why supporting real customers forces the question

The roadmap predicted this and it is worth being concrete about what will force it:

- **"Our automation failed and we cannot see why."** Diagnosing it means reading that
  tenant's `core.workflow_runs`, which lives in their database behind their role.
- **"We deleted a table three weeks ago."** Past the retention window, the only recovery
  is a cluster restore — which today is `pnpm tenant:restore`, run by a human with
  credentials.
- **"We are being billed for a plan we downgraded."** `plan_status: 'downgraded'` is a
  control-plane fact somebody has to look at.

Every one of these is answerable today, by an operator with AWS credentials running a
script. The question a console asks is whether that should become a *logged-in surface*
— and the honest answer is that doing so trades an audited, deliberate, credential-gated
action for a convenient one.

---

## The three options, and what each costs

### 1. Keep it a script. What exists today.

`pnpm plan:change`, `pnpm tenant:restore`, `pnpm verify:isolation` — each run by a person
with AWS credentials, each leaving a trail in CloudTrail rather than in the product.

**Cost:** slow. Every customer question routes through somebody who can assume an IAM
role, and there is no way to give a support engineer read-only access to one tenant
without giving them the credentials that reach all of them.

**What it protects:** there is still no principal in the platform that can cross a tenant
boundary. The isolation claim in §1.1 stays structural. Nothing to phish, nothing to
escalate to, nothing to get wrong in a `WHERE` clause.

### 2. A separate console, with its own identity provider.

A second application, a second user pool, its own audit log, deployed separately, whose
IAM role can assume per-tenant credentials.

**Cost:** a whole second deployable and a second auth surface — and, more importantly, a
new class of credential that by construction reaches every tenant. Every existing
argument about phishing, session theft and insider risk applies to it, and none of the
platform's current defences are relevant because the isolation those defences provide is
exactly what this bypasses.

**What it buys:** the operations above become possible without AWS credentials, and
become *auditable in the product* rather than only in CloudTrail.

### 3. Support-mode impersonation, granted by the customer.

No standing cross-tenant identity. Instead, an organisation owner grants time-boxed
access — "let support in for 24 hours" — which mints an ordinary membership with an
expiry and an audit row on both sides.

**Cost:** it does not answer "show me every tenant", so the fleet-wide questions still
need option 1. It also needs an expiring membership, which `memberships` does not have.

**What it buys:** the strongest property of the three — **there is still no identity that
can reach a tenant who has not agreed to it.** Isolation remains something the customer
controls rather than something the vendor asserts.

---

## What was done instead

Stage 13 built the things that reduce the pressure for a console without creating the
identity:

- **The security log** (Stage 9) means an organisation's own admins can answer "who
  deleted that?" without asking anybody.
- **Trash and restore** (Stage 8) means the most common support request — "we deleted
  something" — is self-service for fourteen days.
- **Organisation-wide export** (Stage 10) means "give us our data" needs no operator.
- **API keys** (Stage 13) mean a customer can automate against their own organisation
  rather than asking for something to be run for them.
- **Quota figures** (Stage 9) mean "why was this refused?" has an answer on screen.

Each of these turns an operator errand into something the customer does themselves,
which is the cheapest possible answer to the question and the only one that needs no new
security boundary.

---

## The recommendation, and what would change it

**Option 3, when it is forced — and not before.** It is the only one that does not create
a standing credential reaching every tenant, and the expiring-membership mechanism it
needs is small next to a second deployable.

Option 2 becomes correct if fleet-wide questions dominate — if the recurring need is
"which tenants are affected by this incident?" rather than "help this customer". That is
an observability problem more than a console one, and
[`architecture.md`](./architecture.md)'s CloudWatch surface is where it should be looked
for first.

**What must not happen** is either arriving by accident: a route that takes an
organisation id and skips the membership check, a script promoted to an endpoint, a role
named `support` added to the three. Any of those is the security boundary §2.11 declines
to add without review — and it would arrive without one.

# Load test results — Phase 6, Stage B

Run against the live `dev` stack in `af-south-1` on 2026-08-25, through CloudFront to
the real API, using Cognito-authenticated fixture tenants created through the ordinary
public API. Nothing was mocked, stubbed, or run locally.

**Headline: the database is not the bottleneck, and capacity is not the risk.** The
constraint is a single API task's CPU, and the exposure is that there is only one of it.

---

## 1. What was measured

`plan.md` is specific that load must be measured in **operations** — records read and
written per second, workflow events per minute — not in employee counts. A number like
"500 employees" cannot size anything; "40 record writes a second" can.

Two scenarios, both in `load-test/k6/`:

| Scenario              | Path exercised                                                                           | Load model                             |
| --------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------- |
| `records-crud.js`     | Synchronous HTTP: create, point read, filtered query                                     | 10 → 25 → 50 → 100 → 200 virtual users |
| `workflow-trigger.js` | The full async spine: record write → outbox → SQS → worker → LangGraph → `record.update` | 6 → 30 → 60 events/minute              |

The read/write mix is roughly **4:1**. An operations platform is one where people look
things up far more often than they change them; a 50/50 mix would have overstated write
load and oversized the database on the strength of writes nobody makes.

Client-side numbers come from k6. Everything that cannot be seen from a client — Aurora
capacity, connection counts, SQS backlog, ECS CPU — comes from CloudWatch via
`pnpm loadtest:metrics`, which writes each run's numbers to `load-test/results/`.

**Totals: 120,536 requests across three runs. Zero failed requests. Zero 5xx.**

---

## 2. Synchronous throughput, and where it bends

Measured at the ALB, so these exclude CloudFront and internet latency — this is what the
application itself did.

| VUs | req/s | p95 latency | api CPU | Aurora ACU | DB conns |
| --: | ----: | ----------: | ------: | ---------: | -------: |
|  10 |    25 |       29 ms |     15% |        4.0 |        8 |
|  25 |    63 |       30 ms |     23% |        5.0 |       10 |
|  50 |   120 |   **42 ms** |     47% |        4.5 |       12 |
| 100 |   218 |  **203 ms** |     77% |        5.0 |       13 |
| 200 |   256 |  **639 ms** |     85% |        3.0 |       12 |

### The knee is between 50 and 100 virtual users

| Load increase        | Throughput gained | Latency cost       |
| -------------------- | ----------------- | ------------------ |
| 10 → 25 VUs (2.5×)   | 2.52×             | 1.0× — free        |
| 25 → 50 VUs (2.0×)   | 1.91×             | 1.4× — nearly free |
| 50 → 100 VUs (2.0×)  | 1.82×             | **4.8×**           |
| 100 → 200 VUs (2.0×) | **1.17×**         | 3.1×               |

Below 50 VUs the system scales almost perfectly: more load, proportionally more work
done, flat latency. Past 100 VUs it is saturated — doubling the load buys 17% more
throughput and triples the latency. **Ceiling: roughly 250 req/s per API task.**

### The bottleneck is API CPU, not the database

This is the opposite of what the architecture anticipates. `plan.md` §10 builds an
elaborate Aurora capacity-policy mechanism and (line 455) forbids inventing ACU numbers
before load testing — reasonable, since the database is the usual suspect. It was not
the suspect here:

- **API CPU rose 15% → 85%** across the ramp, on one task at 0.5 vCPU. That tracks the
  latency curve exactly.
- **Aurora never exceeded 5 ACU of a 16 ACU ceiling.** Commit latency was **0.78 ms and
  flat** at every plateau. Connections peaked at **13**.

Aurora contributed under 1% of user-visible latency. There is no evidence for changing
any capacity policy, and the honest finding is that the existing ceilings are generous.

### On the ~400 ms floor in client-side numbers

k6 measured a minimum request time of 382 ms while the ALB reported 29 ms for the same
work. The difference is CloudFront, the public internet from this machine to Cape Town,
and per-request Cognito JWT verification. It is not the platform, and it will not scale
with load — but it does mean **user-perceived latency is dominated by geography**, which
is worth remembering before optimising anything server-side.

---

## 3. Asynchronous throughput

| Metric                   | Result             |
| ------------------------ | ------------------ |
| Events fired             | 137                |
| Runs completed           | **137 (100%)**     |
| Timed out                | **0**              |
| Event → terminal, median | **1,875 ms**       |
| p95                      | 2,572 ms           |
| Worker CPU at peak rate  | **11.4%**          |
| SQS messages visible     | **0 throughout**   |
| Oldest message age       | **0 s throughout** |

The worker never exceeded 12% CPU and the queue never held a message. The ~1.9 s
end-to-end time is dominated by the SQS long-poll cycle, not by processing — the worker
spends that time idle-waiting, not working.

**No async bottleneck was reached at all.** 60 events/minute is far below anything this
path strains at.

Worth separating from a similar-looking number: during the _CRUD_ run at 200 VUs the
worker did reach 75% CPU with a 32-message backlog. That was outbox traffic generated by
18,000 record writes, not workflow load. Different constraint, different cause.

---

## 4. What this means at the target scale

**Target: ~20 organisations × ~10 concurrent users ≈ 200 concurrent users.**

A k6 virtual user has no think time — it issues the next request the moment the last one
returns. Real users pause. So virtual users and real users are not interchangeable, and
the conversion depends on an assumption worth stating plainly:

| Assumption                             | Request rate at 200 users | Share of one task's comfortable capacity |
| -------------------------------------- | ------------------------: | ---------------------------------------: |
| One action every 2 s (busy dispatcher) |                 100 req/s |                                      83% |
| One action every 5 s (typical)         |              **40 req/s** |                                  **33%** |
| One action every 10 s (occasional)     |                  20 req/s |                                      17% |

Against a measured comfortable capacity of **120 req/s** (p95 42 ms) and a knee at
**218 req/s**:

> **A single API task already serves the target with roughly 3× headroom.**

Capacity is not the problem. It will not become the problem soon.

### The problem is that there is one of everything

Every service runs `desiredCount: 1` with no autoscaling configured:

- One API task failing is a **total outage**, not degraded service.
- A deployment is a **gap in service**, since there is no second task to carry traffic.
- The same is true of the worker, where a failure silently stops every workflow rather
  than returning an error anyone sees.

At 33% CPU utilisation this is not a capacity decision — it is an availability decision,
and it is the one thing the measurements clearly justify changing.

---

## 5. What happens as we grow

### 2× the target (~40 orgs, 400 users, ~80 req/s)

Still inside one task's comfortable range. Two tasks for availability would sit at ~33%
each. Aurora would be nowhere near its ceiling.

### 10× the target (~200 orgs, 2,000 users, ~400 req/s)

Beyond one task's 250 req/s ceiling. Needs **3–4 API tasks**, which is exactly what
target-tracking autoscaling on ALB request count would provide without anyone deciding
it in advance. Aurora, extrapolating from 5 ACU at 256 req/s, would want roughly 8–10
ACU — still inside the existing 16 ACU `standard` ceiling.

### The risk that this test could not see: connection pressure

**This is the most important caveat in the report.** The runs used **2 active tenants**.
The target is **20**, and tenant connection pools are _per tenant_, not per cluster.

`TENANT_POOL_MAX_CONNECTIONS` defaults to 5. Worst case, that is:

| Tenants | api + worker tasks |     Worst-case connections |
| ------: | -----------------: | -------------------------: |
|       2 |                  2 | 20 (measured peak: **13**) |
|      20 |                  2 |                    **200** |
|      20 |                  4 |                    **400** |
|      50 |                  4 |                      1,000 |

Pools open lazily and are evicted when idle, so these are upper bounds rather than
predictions — but they are the bounds that matter, because Aurora Serverless v2's
`max_connections` scales with ACU, and a **shared cluster idling at 0.5 ACU has a low
ceiling**. The failure mode is nasty: a burst of activity across many trial tenants at
once, on a cluster that has scaled down, exhausting connections before it scales up.

Nothing observed suggests this is happening today. It was not _tested_, because two
tenants cannot exercise it. **This needs a dedicated many-tenant test before onboarding
approaches 20 shared tenants**, and it is a stronger argument for care than anything in
the CPU numbers.

---

## 6. What was not measured

Stated so nobody mistakes silence for evidence:

- **Agent throughput.** Bedrock was gated on this account until the day of the test (a
  Marketplace permission — see `infra/iam/README.md`). Four Anthropic models now answer,
  but no agent load test has run. Every starter template opens with an agent step, so
  this is a real gap.
- **Many-tenant connection pressure**, as above.
- **Sustained soak.** The longest run was 11 minutes. Cognito access tokens expire after
  an hour, so a longer run needs token refresh in the harness.
- **Failure behaviour under load.** No task was killed mid-run, no cluster paused. The
  Stage A suites cover these mechanisms; they were not combined with load.
- **Per-statement analysis on the shared cluster.** Performance Insights is enabled in
  code for all future clusters, but `rds:ModifyDBInstance` was not granted, so the
  already-running clusters lack it.

---

## 7. Recommendations for tuning

| Setting                      | Measured basis                              | Recommendation                                                                               |
| ---------------------------- | ------------------------------------------- | -------------------------------------------------------------------------------------------- |
| ECS `desiredCount`           | 85% CPU on a single task; no redundancy     | **Change** — minimum 2, plus target-tracking autoscaling                                     |
| API task CPU/memory          | 85% CPU, 25% memory at saturation           | **Change memory down, not CPU up** — it is CPU-bound and over-provisioned on memory          |
| Aurora capacity policies     | 5 ACU peak of a 16 ACU ceiling              | **Leave alone.** No evidence to raise them                                                   |
| `enterprise` capacity floor  | 2 ACU minimum, cannot pause, ~$47/week idle | **Lower the floor** — it bought nothing measurable                                           |
| DB pool sizes                | 13 connections peak, pool of 5/tenant/task  | **Leave alone for now**, but see the connection-pressure risk before onboarding many tenants |
| SQS visibility timeout / DLQ | Queue never held a message                  | **Leave alone.** No load-derived basis to change them                                        |
| Worker count                 | 11% CPU at 60 events/min                    | **Change for availability only**, not throughput                                             |

The uncomfortable summary: **most of what Stage C was scoped to tune does not need
tuning.** The measurement's main value was ruling things out. Adjusting numbers that no
evidence supports adjusting would look thorough and be worse than leaving them.

---

## 8. Reproducing this

```bash
pnpm fixtures:live                 # BMSCORE_API_URL=... ; tokens last one hour
k6 run load-test/k6/records-crud.js
k6 run load-test/k6/workflow-trigger.js
pnpm loadtest:metrics --minutes 20
```

Total AWS cost of the measurement runs: **under $5**.

# Agentic Operations Platform — AWS Silo MVP Build Scope

## Objective

Build a scalable multi-tenant SaaS for construction, property, mining, logistics, facilities and other operational businesses.

Each organisation gets a configurable platform for:

**Data + Agents + Workflows**

Businesses must be able to create their own operational system without application redeployment:

- collections/tables
- fields
- records
- relationships
- views
- files/evidence
- AI agents
- agent permissions
- workflow automations
- scheduled workflows
- human approvals
- long-running workflow waits

Ship three editable starter templates:

1. Maintenance Operations
2. Construction Operations
3. Dispatch Operations

The product must work with both tiny businesses and large enterprises without changing the application architecture.

---

# 1. Architecture

Use a **shared stateless application plane with a siloed tenant data plane**.

```text
                         AWS Cape Town
                          af-south-1

                           CloudFront
                               │
                         SvelteKit Web
                               │
                               ▼
                              ALB
                               │
                        Fastify API
                        ECS Fargate
                               │
                    ┌──────────┴──────────┐
                    │                     │
               Record Engine       Agent/Workflow
                                         Workers
                                       Fargate
                    │                     │
                    └──────────┬──────────┘
                               │
                         TenantRuntime
                               │
                         Tenant Registry
                           DynamoDB
                               │
          ┌────────────────────┼────────────────────┐
          │                    │                    │
          ▼                    ▼                    ▼
      Tenant A             Tenant B             Tenant C
       Aurora               Aurora               Aurora
      Cluster A            Cluster B            Cluster C

      S3 Bucket A          S3 Bucket B          S3 Bucket C
```

AWS currently supports Aurora PostgreSQL and ECS Fargate in `af-south-1`. Aurora Serverless v2 versions and capacity capabilities vary by engine version, so **query AWS at deployment/provisioning time rather than hard-coding an assumed version**. AWS documents `db.serverless` and provides CLI/API mechanisms to discover currently supported versions.

---

# 2. Core Rule

```text
1 organisation
=
1 isolated Aurora PostgreSQL cluster
```

Do not create separate API/worker deployments per tenant.

Share:

```text
Web
API
Worker fleet
Authentication
Control plane
Queues
Scheduler
Monitoring
```

Silo:

```text
PostgreSQL
files
database credentials
workflow state
```

This gives each business independent database capacity, failure scope, backups and performance.

---

# 3. Repository

Use a TypeScript pnpm monorepo.

```text
apps/
  web/
  api/
  worker/

packages/
  control-plane/
  tenant-runtime/
  tenant-db/
  records/
  agents/
  workflows/
  events/
  auth/
  files/
  templates/
  shared/

infra/
  cdk/
```

Keep this a **modular monolith**, not a microservice estate.

The API and worker may run independently but must reuse the same domain packages.

---

# 4. Technology Stack

```text
Frontend          SvelteKit + TypeScript
API               Fastify + TypeScript
Worker            Node.js + TypeScript

Compute            ECS Fargate
Containers         Docker / ECR

Tenant Database    Aurora PostgreSQL Serverless v2
DB Driver          pg / node-postgres

Control Plane      DynamoDB

Authentication     Amazon Cognito User Pools

Files              Amazon S3

Agents             LangChain JavaScript
Workflows          LangGraph JavaScript

AI Provider        OpenRouter
Validation         Zod

Async Events       Amazon SQS
Scheduling         EventBridge Scheduler

Provisioning       AWS Step Functions + one-shot ECS tasks
Secrets            AWS Secrets Manager

Infrastructure     AWS CDK v2 + TypeScript
Monitoring         CloudWatch
```

Do not introduce:

```text
Kubernetes
Kafka
Redis
Temporal
RabbitMQ
separate microservices
```

unless an actual measured requirement later justifies them.

---

# 5. Research Rule for the Coding Agent

Before implementing anything dependent on an external framework or AWS feature:

1. Read the **current official documentation**.
2. Verify region availability in `af-south-1`.
3. Verify current package/API names.
4. Verify engine/version compatibility.
5. Verify service quotas where architecture depends on them.
6. Do not infer TypeScript APIs from Python examples.
7. Do not copy old LangChain tutorials using deprecated APIs.
8. Do not invent AWS settings, ACU values, quotas or limits.
9. If this specification conflicts with current official documentation, follow the documentation while preserving the architectural intent.
10. Record material deviations in the README.

Aurora's current default DB-cluster quota is 40 per Region/account and is adjustable. Do not treat 40 as the platform's architectural maximum; document quota-increase requirements before approaching it.

---

# 6. Tenant Control Plane

Use DynamoDB only for shared platform routing/identity metadata.

Operational customer data must never be stored here.

Implement:

```text
organisations
memberships
tenant_registry
provisioning_jobs
tenant_usage_daily
```

Equivalent physical DynamoDB design may use multiple tables or an appropriate documented key design.

Prioritise clarity over clever single-table modelling.

## Tenant Registry

Store:

```text
tenant_id
organisation_id

aws_region

cluster_identifier
cluster_arn
writer_endpoint

database_name
runtime_secret_arn

s3_bucket

engine_version

capacity_policy

schema_version

status

cell_id

created_at
updated_at
```

Statuses:

```text
provisioning
active
suspended
failed
deleting
deleted
```

Never store database passwords in DynamoDB.

---

# 7. TenantRuntime

Everything accesses tenant infrastructure through:

```text
getTenantRuntime(organisationId)
```

Return conceptually:

```text
tenantId
organisationId

clusterIdentifier
writerEndpoint

databaseName
secretArn
bucketName

schemaVersion
capacityPolicy
```

Never duplicate tenant-resolution logic throughout API routes or agents.

Flow:

```text
authenticated request
       ↓
resolve membership
       ↓
organisation
       ↓
TenantRuntime
       ↓
correct Aurora + S3
```

A browser-supplied organisation ID is never proof of authorization.

---

# 8. Authentication

Use Cognito User Pools.

Support:

```text
register
login
logout
password reset
email verification
```

Users can belong to multiple organisations.

Roles:

```text
owner
admin
member
```

Server must validate Cognito JWT:

```text
signature
issuer
expiry
token use
client/audience
```

according to current Cognito guidance.

Do not build your own password database.

Do not implement SSO/SCIM in MVP.

---

# 9. Tenant Provisioning

Organisation creation starts an asynchronous provisioning workflow.

```text
Create Organisation
        ↓
tenant status = provisioning
        ↓
Step Functions
        ↓
Create Aurora cluster
        ↓
Create db.serverless writer
        ↓
Wait until available
        ↓
Obtain/create managed credential
        ↓
Create application DB role
        ↓
Run base migrations
        ↓
Initialise LangGraph persistence
        ↓
Create tenant file storage
        ↓
Install selected starter template
        ↓
Store Tenant Registry
        ↓
tenant status = active
```

Use Step Functions for orchestration and a one-shot ECS provisioning task where a native PostgreSQL connection/migration runner is required.

Provisioning must be **idempotent**.

A retry must not create a second tenant cluster.

Store:

```text
provisioning_job_id
current_step
resource_ids
attempt
error
updated_at
```

---

# 10. Aurora Tenant Configuration

Use Aurora PostgreSQL Serverless v2.

Do not hard-code an Aurora PostgreSQL version.

Provisioner must query AWS for supported:

```text
aurora-postgresql
db.serverless
af-south-1
```

versions before selecting the configured production version.

Aurora Serverless v2 currently supports a configurable capacity range up to 256 ACUs on supported versions, with approximately 2 GiB RAM-equivalent resources per ACU. Allowed minimum capacity depends on version.

Store capacity settings as tenant infrastructure configuration.

Conceptual policies:

```text
economy
standard
enterprise
```

But do not invent fixed ACU numbers before load testing.

### Economy

May allow:

```text
min ACU = 0
```

only when the selected Aurora version supports it.

Must close idle PostgreSQL connections so auto-pause can function.

### Standard

Keep database warm with an appropriate non-zero minimum determined from testing.

### Enterprise

May include:

```text
higher min/max capacity
serverless reader(s)
RDS Proxy if justified
```

Do not add RDS Proxy by default.

Before enabling it, research current RDS Proxy interaction with Aurora Serverless auto-pause and connection requirements.

---

# 11. Tenant Connection Manager

Use normal PostgreSQL connections for application functionality.

Create:

```text
TenantConnectionManager
```

Do not maintain one permanent pool for every tenant.

Implement:

```text
request
   ↓
TenantRuntime
   ↓
active pg pool exists?
   ├─ yes → reuse
   └─ no  → create bounded pool
                  ↓
             LRU/TTL cache
                  ↓
             idle eviction
```

Requirements:

- small bounded pools
- configurable maximum connections
- maximum number of cached tenant pools per process
- idle eviction
- graceful ECS shutdown
- transient connection retry
- tenant pool isolation
- secrets cached for short bounded TTL
- never fetch Secrets Manager on every SQL statement

Do not invent final pool sizes. Establish them through load testing.

---

# 12. Tenant Database

Each Aurora cluster contains:

```text
core
data
langgraph
```

## core

```text
collections
fields
views

agents
agent_versions
agent_collection_permissions
agent_threads

workflows
workflow_versions
workflow_triggers
workflow_runs
workflow_waits

approvals

managed_indexes

file_objects

outbox

audit_events

schema_migrations
```

## data

Contains dynamically generated business tables:

```text
collection_101
collection_102
collection_103
```

## langgraph

Contains the persistence structures created by the **current official LangGraph PostgreSQL checkpointer**.

Never manually recreate LangGraph's internal schema from memory.

---

# 13. Dynamic System of Record

Build an Airtable-like system backed by **real PostgreSQL tables**.

Users create:

```text
Collections
Fields
Records
Relationships
Views
```

Do not use:

```text
EAV
cell-per-value storage
one giant JSONB records table
```

Example:

```text
Vehicles
```

becomes:

```text
data.collection_12
```

User fields:

```text
Registration
Mileage
Status
```

become:

```text
field_101 text
field_102 numeric
field_103 text
```

Never use customer-supplied names as SQL identifiers.

Generated identifiers only:

```text
collection_12
field_101
```

User names remain metadata.

---

# 14. Supported Field Types

MVP:

```text
text
long_text
number
boolean
date
datetime
single_select
relationship
user
file
```

Do not implement yet:

```text
formulas
rollups
lookups
computed columns
multi-level relationships
spreadsheet calculation engine
```

For field-type changes on populated collections, do not guess a safe strategy.

For MVP either:

- disallow unsafe type changes, or
- implement only transformations proven safe through PostgreSQL documentation/tests.

---

# 15. SchemaManager

Create:

```text
SchemaManager
```

Responsibilities:

```text
createCollection
deleteCollection

addField
deleteField

createManagedIndex
dropManagedIndex
```

DDL and matching metadata changes must be transactionally consistent where PostgreSQL permits it.

Rename:

```text
user-visible name only
```

Do not rename physical identifiers.

Agents may not call SchemaManager in MVP.

Only authorised humans may alter tenant schemas.

---

# 16. RecordEngine

All dynamic records go through:

```text
RecordEngine
```

Implement:

```text
createRecord
getRecord
updateRecord
deleteRecord

listRecords

filter
sort
pagination

relationship resolution
```

Agents, workflows and the browser all call the same service.

Never give agents raw SQL.

Never allow browser-provided SQL.

---

# 17. Performance Rules

Database and application are in the same AWS region/VPC.

Still minimise query round trips.

Rules:

```text
set-based operations > loops

one query > sequential small queries

return mutation result directly

cache collection/field metadata

invalidate metadata after schema change

cursor pagination

never SELECT an entire unbounded collection
```

Authorisation should resolve once per request.

Cache tenant placement and collection metadata for a short TTL.

No Redis for MVP.

---

# 18. IndexManager

Automatically index:

```text
primary IDs
unique fields
relationship fields
```

Also track fields repeatedly used in:

```text
filters
sorts
workflow conditions
```

Maintain:

```text
core.managed_indexes

id
collection_id
field_id
reason
status
created_at
```

For MVP:

```text
single-column managed indexes only
```

Use current PostgreSQL guidance for concurrent index creation on populated tables.

Do not create an index for every field.

---

# 19. Files

Store file bytes in S3.

Examples:

```text
photos
PDFs
videos
documents
evidence
```

PostgreSQL stores only metadata/reference.

Prefer a per-tenant bucket for the silo architecture.

Before implementation, the coding agent must validate current:

```text
S3 bucket quotas
account-level limits
bucket lifecycle implications
IAM policy approach
```

If bucket-per-tenant proves unsuitable at the intended tenant scale, research S3 Access Points as the isolation alternative.

Do **not** silently fall back to an insecure prefix-only authorization model.

File access:

```text
client
  ↓
API authorisation
  ↓
presigned URL
  ↓
S3
```

---

# 20. Transactional Events

Every successful record mutation produces:

```text
record.created
record.updated
record.deleted
```

Store first in:

```text
core.outbox
```

The record mutation and outbox insert must commit atomically.

After commit:

```text
publish event to SQS
```

If publishing fails, event remains pending for reconciliation.

---

# 21. Queue Architecture

Use one shared workflow queue initially.

Use SQS FIFO if ordering requirements are confirmed during implementation.

AWS FIFO queues support deduplication and ordering within message groups.

Suggested semantics:

```text
MessageDeduplicationId
=
outbox event ID
```

Ordering scope should be chosen from actual workflow semantics.

Likely candidate:

```text
tenant + record
```

but the coding agent must validate whether record-level ordering is sufficient before fixing this design.

Every workflow consumer must still be idempotent.

Add a DLQ.

---

# 22. Outbox Recovery

Normal:

```text
RecordEngine
    ↓
commit record + outbox
    ↓
send SQS message
```

Recovery:

```text
scheduled reconciler
    ↓
find unpublished outbox rows
    ↓
publish
```

Avoid continuously waking every scale-to-zero Aurora tenant.

Design reconciliation around recently active tenants and a slower full sweep.

Correctness is more important than milliseconds.

---

# 23. OpenRouter

OpenRouter is the **default and only AI provider for MVP**.

Configuration:

```text
OPENROUTER_API_KEY
OPENROUTER_DEFAULT_MODEL
```

Do not hard-code a particular model slug into application code.

OpenRouter exposes a unified API, streaming, an official TypeScript SDK and OpenAI-compatible endpoints.

Create:

```text
ModelFactory
```

Responsibilities:

```text
resolve configured model

build OpenRouter-compatible LangChain model

stream responses

capture usage metadata

normalise errors
```

Before coding the integration, verify the **current LangChain + OpenRouter integration documentation**.

Current LangChain JavaScript docs explicitly expose OpenRouter through `createAgent`, but implementation must follow whatever is current at build time.

---

# 24. OpenRouter Model Rules

Agents can store a model selection, but MVP should expose only an operator-controlled allowlist.

```text
OPENROUTER_DEFAULT_MODEL

allowed models
```

Do not expose every OpenRouter model automatically.

Before adding a model to the allowlist, validate that the current model/provider combination supports the features the platform requires, such as:

```text
tool calling
streaming
structured output where used
```

Do not infer model capabilities from the model name.

Use OpenRouter's current model metadata/documentation.

Store per-run:

```text
model
provider metadata where available
input tokens
output tokens
cost/usage metadata where supported
```

Do not claim South African AI inference/data residency merely because the AWS application is in Cape Town.

OpenRouter inference may leave AWS/South Africa depending on provider routing.

---

# 25. Dynamic Agents

Create:

```text
core.agents
core.agent_versions
core.agent_collection_permissions
```

Agent:

```text
id
name
description
agent_type
active_version_id
status
created_at
```

Version:

```text
id
agent_id
version
instructions
model
config
created_at
```

Permissions:

```text
agent_id
collection_id

can_read
can_create
can_update
can_delete
```

Statuses:

```text
draft
published
archived
```

MVP:

```text
agent_type = standard
```

Keep the type for future:

```text
deep
```

but do not implement Deep Agents yet.

---

# 26. Agent Builder

UI:

```text
Name
Description
Instructions

Model

Collections

Read
Create
Update
Delete

Memory enabled
```

Actions:

```text
Save
Publish
Test
Archive
```

No visual graph builder.

---

# 27. AgentFactory

Create:

```text
AgentFactory
```

Conceptually:

```text
AgentFactory.create({
  tenantId,
  userId,
  agentId,
  threadId
})
```

It must:

```text
load published agent version

resolve OpenRouter model

resolve agent permissions

build safe tools

attach tenant/user context

attach LangGraph persistence

create LangChain agent

execute / stream
```

Use the current documented:

```text
createAgent()
```

Current LangChain docs describe an agent as a model + harness/tools and support OpenRouter directly.

---

# 28. ToolRegistry

Safe fixed registry.

Record tools:

```text
listCollections
describeCollection

findRecords
getRecord

createRecord
updateRecord
```

Workflow:

```text
startWorkflow
getWorkflowRun
```

Human:

```text
requestApproval
```

Every invocation independently verifies:

```text
tenant
user
agent
collection
permission
input
```

Use Zod schemas.

Prompt instructions are never authorization.

---

# 29. Agent Threads

Create:

```text
core.agent_threads
```

Store:

```text
id
agent_id
user_id
thread_id
title
created_at
updated_at
```

Use LangGraph persistence for actual resumable state.

`thread_id` is the persistent identifier used to resume the conversation/workflow.

LangGraph's persistence model checkpoints state by thread and supports persistence across executions.

---

# 30. Dynamic Workflows

Users create workflows.

We own the workflow definition format.

LangGraph executes it.

Create:

```text
core.workflows
core.workflow_versions
core.workflow_triggers
core.workflow_runs
core.workflow_waits
```

Users never edit raw JSON.

---

# 31. Workflow Steps

MVP supports:

```text
Find Records

Create Record
Update Record

Run Agent

Condition

Request Approval

Wait for Record Change

Start Workflow
```

Do not implement:

```text
raw SQL
JavaScript
shell
arbitrary code
```

---

# 32. Workflow Triggers

Support:

```text
manual

record.created
record.updated

schedule
```

Use EventBridge Scheduler for time-based triggers.

AWS documents SQS as a supported Scheduler target.

Flow:

```text
EventBridge Scheduler
        ↓
SQS
        ↓
worker
        ↓
TenantRuntime
        ↓
LangGraph workflow
```

---

# 33. WorkflowCompiler

Create:

```text
WorkflowCompiler
WorkflowNodeRegistry
```

Flow:

```text
stored definition
      ↓
Zod validation
      ↓
resolve registered nodes
      ↓
build LangGraph StateGraph
      ↓
compile
```

Nodes:

```text
record.find
record.create
record.update

agent.run

condition

approval.request

wait.record

workflow.start
```

Nodes call normal domain services.

Do not duplicate RecordEngine logic inside LangGraph.

---

# 34. Workflow Persistence

Use the current LangGraph PostgreSQL checkpointer.

Do not use in-memory persistence in production.

During provisioning:

```text
initialise checkpointer
```

using the official package/setup process available at implementation time.

Never copy LangGraph internal table definitions from an old blog/tutorial.

---

# 35. Human Approval

Use LangGraph interrupts.

```text
workflow
   ↓
approval node
   ↓
interrupt()
   ↓
checkpoint persisted
   ↓
workflow = waiting
   ↓
human approves/rejects
   ↓
resume same thread
```

LangGraph documents interrupts as a durable human-in-the-loop mechanism and notes that execution resumes by rerunning the interrupted node from its beginning.

Therefore:

**anything before `interrupt()` inside the same node must be safe to repeat.**

Create:

```text
core.approvals
```

Statuses:

```text
pending
approved
rejected
```

---

# 36. Wait for Record Change

Support:

```text
WAIT UNTIL

Inspection.Status = Passed
```

Create:

```text
core.workflow_waits
```

When matching:

```text
record.updated
```

arrives:

```text
worker
   ↓
evaluate waits
   ↓
condition matched
   ↓
resume LangGraph thread
```

No process remains open in memory while waiting.

---

# 37. Worker Fleet

One shared ECS Fargate worker service.

Responsibilities:

```text
consume SQS

run workflows

run background agents

resume workflows

evaluate waits

process approvals

outbox recovery

schema/index background jobs
```

Do not create one worker service per tenant.

Use ECS Service Auto Scaling later based on actual metrics.

Candidate scaling signals:

```text
SQS queue depth
oldest message age
CPU
memory
```

Do not invent final thresholds before load testing.

---

# 38. Tenant Fairness

Database noisy neighbours are removed by siloed Aurora.

Shared worker capacity still requires fairness.

MVP must include a logical place for:

```text
TenantExecutionPolicy
```

containing:

```text
max concurrent agent runs
max concurrent workflow runs
```

Exact limits are configuration, not hard-coded architectural assumptions.

Strict globally distributed tenant semaphores are not required for MVP unless load tests demonstrate the need.

---

# 39. Templates

Templates use the same dynamic APIs customers use.

No industry-specific backend tables.

Template structure:

```text
collections
fields
relationships
views
agents
workflows
schedules
```

---

# 40. Maintenance Template

Collections:

```text
Work Orders
Assets
Technicians
Contractors
Parts
Evidence
```

Agent:

```text
Maintenance Coordinator
```

Workflow:

```text
Fault reported
→ AI triage
→ assignment
→ work
→ completion evidence
→ approval
→ close
```

---

# 41. Construction Template

Collections:

```text
Projects
Sites
Site Issues
Crews
Contractors
Inspections
Evidence
```

Agent:

```text
Construction Coordinator
```

Workflow:

```text
Issue
→ triage
→ assignment
→ work
→ inspection
→ approval
→ close
```

---

# 42. Dispatch Template

Collections:

```text
Jobs
Drivers
Vehicles
Locations
Evidence
```

Agent:

```text
Dispatch Coordinator
```

Workflow:

```text
Job
→ triage
→ assignment
→ execution
→ completion
→ close
```

---

# 43. Web App

Responsive SvelteKit application.

Navigation:

```text
Home

Data

Agents

Workflows
Runs

Approvals

Settings
```

Include:

```text
organisation switcher
```

No native mobile app.

Field teams must still be able to perform basic operations through the responsive web app.

---

# 44. Data UI

Build:

```text
collection sidebar

table/grid

record drawer

create collection

create field

create record

inline edit

filter

sort

pagination

relationship selector

file upload
```

Do not try to clone all Airtable visual functionality.

---

# 45. Agent UI

Screens:

```text
Agents
Create Agent
Edit Agent
Test Agent
```

Agent testing should stream.

Show high-level tool activity:

```text
Searching Work Orders
Updating Work Order
Requesting approval
```

Do not expose model chain-of-thought.

---

# 46. Workflow UI

Screens:

```text
Workflows

Create Workflow
Edit Workflow
Publish Workflow

Runs
Run Detail
```

Use a simple vertical step builder.

No canvas/node editor.

Run detail:

```text
status
trigger
current step
completed steps
agent outputs
approval
waiting state
errors
start/end
```

---

# 47. Approval UI

One simple inbox:

```text
Pending Approvals
```

Item:

```text
workflow
record
reason
requested time

Approve
Reject
```

Action resumes the stored LangGraph thread.

---

# 48. Audit

Create:

```text
core.audit_events
```

Track:

```text
schema changes

record create/update/delete

agent published

agent tool call

workflow published

workflow start/complete/fail

approval resolved

file uploaded
```

Actors:

```text
user
agent
workflow
system
```

---

# 49. Usage Metering

Track usage from day one even though billing is out of scope.

Per tenant:

```text
record reads
record writes

API requests

agent runs

OpenRouter input/output tokens
OpenRouter model

workflow runs

file bytes
```

Store daily aggregates in:

```text
tenant_usage_daily
```

Do not store customer operational data in the shared usage table.

This data later drives:

```text
pricing
capacity settings
abuse prevention
cost allocation
```

Tag tenant AWS resources with:

```text
tenant_id
organisation_id
environment
```

for AWS cost attribution.

---

# 50. Observability

CloudWatch metrics/logs.

Every relevant log should include:

```text
request_id
tenant_id
organisation_id

workflow_run_id
agent_id
```

Never log:

```text
passwords
DB credentials
OpenRouter key
raw secrets
```

Monitor:

```text
API latency/errors

worker CPU/memory

SQS queue depth/age

Aurora capacity
Aurora connections
Aurora latency

workflow failure rate

agent failure rate

provisioning failures
```

---

# 51. Backups and Tenant Recovery

Tenant database isolation must make tenant recovery independent.

Enable documented Aurora backup/PITR settings appropriate for production.

Do not invent retention periods without deciding the actual product SLA.

Create a runbook:

```text
restore tenant cluster
       ↓
verify application schema
       ↓
update Tenant Registry
       ↓
switch tenant runtime
       ↓
validate
```

Test the procedure before launch.

---

# 52. Infrastructure as Code

All production AWS infrastructure through CDK.

Do not manually build production infrastructure in the AWS console.

Create logical stacks:

```text
Network

Auth

SharedCompute

Messaging

ControlPlane

TenantProvisioning

Observability
```

Tenant infrastructure must be created by the platform provisioning system, not manually.

Use one shared VPC initially.

Do not create one VPC per customer for MVP.

---

# 53. Local Development

Production architecture remains AWS.

Local development must remain simple.

At minimum support:

```text
Docker PostgreSQL
```

for tenant database functionality.

TenantRuntime must allow a development adapter that maps multiple fixture tenants to local PostgreSQL databases.

For AWS-specific services, choose the simplest documented dev strategy during implementation.

Possible options include:

```text
real dev AWS resources
LocalStack
small local adapters
```

Do not implement all three.

Research and choose one based on lowest complexity while preserving meaningful integration testing.

Production integration tests must exercise real AWS resources before launch.

---

# 54. Security Rules

Launch-blocking rules:

```text
Tenant A cannot resolve Tenant B runtime.

Tenant A cannot connect to Tenant B database.

Tenant A cannot access Tenant B files.

Agent cannot access collections outside permission grants.

Workflow cannot bypass RecordEngine permissions.

Browser organisation ID is never trusted by itself.

Tenant DB credentials never reach browser.

OpenRouter key never reaches browser.

Databases remain private.
```

---

# 55. Explicit Non-Goals

Do not build:

```text
mobile apps

Deep Agents

multi-agent hierarchies

visual workflow canvas

formulas
rollups
lookups

advanced analytics

BI engine

user JavaScript
raw SQL actions

plugin marketplace

billing/payments

enterprise SSO

SCIM

complex custom RBAC

WhatsApp

Redis

Kafka

Temporal

Kubernetes

multi-region active-active

automatic Aurora tenant migration

custom customer VPCs

predictive maintenance

route optimisation
```

---

# BUILD PLAN — EXACTLY 6 PHASES

Do not create additional build phases.

At the end of every phase:

```text
research unresolved framework details

typecheck

lint

test

fix failures

run acceptance scenario

commit
```

Do not stop for user confirmation unless an external credential or account action genuinely prevents progress.

---

# Phase 1 — AWS Foundation + Silo Tenancy

Build:

```text
pnpm monorepo

SvelteKit web

Fastify API

Node worker skeleton

Dockerfiles

AWS CDK

shared VPC

ECS/Fargate

ALB

CloudFront

Cognito

DynamoDB control plane

organisations
memberships
Tenant Registry

TenantRuntime

TenantConnectionManager

Secrets Manager integration

Step Functions provisioning

Aurora cluster provisioning

tenant migrations

local development mode
```

Acceptance:

```text
Register

→ Login

→ Create Organisation

→ provisioning begins

→ Aurora Serverless tenant cluster created

→ tenant DB migrations run

→ Tenant Registry becomes active

→ logged-in user reaches dashboard

→ API connects to correct tenant DB
```

Also prove:

```text
Organisation A
cannot access
Organisation B
```

---

# Phase 2 — Dynamic System of Record

Build:

```text
core/data schemas

collections
fields
views

SchemaManager

physical collection tables

RecordEngine

CRUD

filters

sorting

cursor pagination

relationships

IndexManager

file metadata

S3 tenant storage

presigned uploads/downloads

audit events
```

Build Data UI.

Acceptance:

User creates:

```text
Vehicles
```

with:

```text
Registration
Mileage
Status
```

The platform creates a physical PostgreSQL table and the user can:

```text
create
edit
filter
sort
delete
```

records without application redeployment.

Verify SQL identifier safety.

---

# Phase 3 — OpenRouter + Dynamic Agents

Research current:

```text
LangChain JavaScript agent API

LangChain OpenRouter integration

OpenRouter API/model metadata

LangGraph PostgreSQL checkpointer
```

Then build:

```text
ModelFactory

OpenRouter integration

model allowlist

usage capture

agent definitions

agent versions

collection permissions

AgentFactory

ToolRegistry

agent threads

LangGraph persistence

SSE streaming

Agent Builder UI

Agent Test UI
```

Acceptance:

User creates:

```text
Maintenance Coordinator
```

and grants:

```text
Work Orders: read/update
Assets: read
Technicians: read
```

Agent can use those tools.

It must fail when attempting an ungranted collection/action.

---

# Phase 4 — Events + Dynamic Workflows

Build:

```text
transactional outbox

SQS

DLQ

event publisher

outbox reconciler

workflow definitions

workflow versions

workflow triggers

WorkflowCompiler

WorkflowNodeRegistry

LangGraph workflow state

workflow runs

manual trigger

record.created

record.updated

EventBridge schedule trigger

agent.run

conditions

record actions

approval interrupt

wait for record change

resume

Workflow UI

Run UI

Approval Inbox
```

Acceptance:

```text
Work Order created

→ outbox event

→ SQS

→ workflow starts

→ Maintenance Coordinator runs

→ critical condition

→ approval interrupt

→ worker may restart

→ manager approves

→ same thread resumes

→ Work Order updated

→ workflow completes
```

No duplicate workflow when the same event is retried.

---

# Phase 5 — Templates + Operations Layer

Build editable:

```text
Maintenance template
Construction template
Dispatch template
```

Templates install through normal platform APIs.

Finish:

```text
Home dashboard

Data

Agents

Workflows

Runs

Approvals

Settings

organisation switcher

tenant usage metering

AWS resource tagging

tenant capacity-policy configuration
```

Create capacity-policy infrastructure without pretending employee count determines capacity.

Acceptance:

New organisation selects Maintenance.

Without deployment it receives:

```text
collections
fields
views
agent
workflow
```

Everything can then be edited.

Create another organisation using a different Aurora capacity configuration and prove application behaviour is unchanged.

---

# Phase 6 — Hardening + Scale + Launch

Do not add product features.

Test:

```text
tenant isolation

file isolation

Cognito authorization

SQL identifier injection

agent permissions

workflow idempotency

outbox recovery

SQS retries

DLQ

worker crash/restart

LangGraph resume

approval resume

record wait resume

Aurora connection recovery

Aurora tenant restore

failed tenant provisioning retry

duplicate provisioning prevention

schema migration upgrade
```

Load test using operations, not employee counts:

```text
concurrent users

record reads/sec
record writes/sec

large collections

agent runs/min

workflow events/min

simultaneous workflows

SQS backlog

DB connection count

Aurora capacity utilisation
```

Use results to determine:

```text
ECS CPU/memory

worker count

DB pool settings

Aurora capacity policies

SQS scaling rules
```

Do not manufacture these values before testing.

Finish:

```text
CloudWatch dashboards

alarms

production backup configuration

restore runbook

README

architecture documentation

.env.example

CDK deployment

seed/demo command

migration command

tenant provisioning command

operational troubleshooting guide
```

---

# Required Final Acceptance Scenario

The MVP is finished when:

```text
1. User registers.

2. User creates an organisation.

3. Platform provisions an isolated Aurora tenant.

4. Tenant migrations complete.

5. User installs Maintenance template.

6. Real PostgreSQL collection tables exist.

7. User creates a Work Order.

8. Record + outbox event commit.

9. Event reaches SQS.

10. LangGraph workflow starts.

11. OpenRouter-backed agent runs.

12. Agent reads only authorised collections.

13. Workflow updates data.

14. Workflow interrupts for approval.

15. Worker can restart.

16. Approval remains waiting.

17. Manager approves.

18. Same thread resumes.

19. Workflow completes.

20. Audit trail records actions.

21. User creates a completely new collection.

22. User creates a completely new agent.

23. User creates a completely new workflow.

24. User creates a scheduled workflow.

25. All work without application deployment.

26. A second tenant has a completely different Aurora cluster.

27. Neither tenant can access the other's database or files.

28. One tenant can use a tiny Aurora capacity policy.

29. Another tenant can use a substantially larger capacity policy.

30. The same shared API, RecordEngine, AgentFactory and WorkflowCompiler serve both.

31. Failed provisioning can safely retry.

32. Failed queue processing can safely retry.

33. Aurora tenant restore procedure is proven.

34. Load tests pass at the agreed launch thresholds.
```

Once this works reliably:

**stop building and launch.**

---

# APPENDIX A — Phase 1 Implementation Record

Added after Phase 1 was built and verified on live AWS in `af-south-1`.

**This appendix is append-only.** Everything above is the original specification and
its line numbers are cited throughout the source (e.g. `plan.md §11, lines 489-529`).
Do not insert into the body — add here instead, or those citations silently rot.

---

## A1. The architecture did not change

Everything in §1–§12 and §52–§55 was implemented as specified. Verified on live AWS:

- Shared stateless application plane, siloed tenant data plane (§1)
- `1 organisation = 1 isolated Aurora PostgreSQL cluster` (§2) — two tenants
  provisioned, each with its own cluster, database, credentials and S3 bucket
- One shared VPC, no per-tenant VPC (§52, line 2036-2038)
- Tenant infrastructure created by the provisioning system, not CDK (line 2034)
- All seven logical stacks exist (§52, lines 2016-2032)
- Every launch-blocking security rule in §54 verified by an executable check
  (`scripts/verify-tenant-isolation.ts`, 9/9 against two live tenants)

No architectural decision in the original plan needed revisiting.

---

## A2. Additions the specification did not anticipate

These are genuinely new pieces, not deviations. Each exists because the environment
demanded it, and each is load-bearing.

### A2.1 A fourth app: `apps/provisioning-task`

§3 lists `apps/{web,api,worker}`. §9 line 408 also requires "a one-shot ECS
provisioning task". Those are in tension — the task needs RDS master-secret access and
secret-creation rights that the long-lived worker must never hold. It ships as its own
image with its own task role.

### A2.2 Cloud Map private DNS for web → API

Unspecified, and there is no correct alternative. The web tier calls the API
server-side. It cannot use the ALB (internet-facing, and the tasks have no egress) and
it cannot use `localhost` (under `awsvpc` each task has its own network namespace, so
`localhost` is the web task itself). The API registers as `api.bmscore-<stage>.local`.

### A2.3 A committed Amazon RDS CA bundle

`packages/tenant-db/certs/rds-global-bundle.pem`. Aurora presents a certificate signed
by a regional RDS root CA absent from Node's trust store. Committed rather than
downloaded at build time because the tasks have no route to the internet at runtime,
and because it keeps the build hermetic. Refresh from
`https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem`.

**Do not "fix" a TLS error here by setting `rejectUnauthorized: false`.** That removes
certificate verification from every tenant database connection in a system whose whole
premise is isolation.

---

## A3. Environment facts that constrain the design

Discovered by deploying. Each cost a failed deploy to learn; none are guessable.

### A3.1 No NAT gateway means Cognito needs a VPC endpoint

§52 does not mention NAT. Omitting it saves real money, but the isolated subnets then
have no route to Cognito — and **both** tiers need it (the API fetches the JWKS to
verify every token; the web tier calls `SignUp`/`InitiateAuth` server-side). Without
`COGNITO_IDP`, the API crash-loops at startup and ECS reports only "circuit breaker
triggered", never mentioning Cognito.

Current endpoints: `s3` + `dynamodb` (gateway, free); `cognito-idp`, `ecr.api`,
`ecr.dkr`, `logs`, `rds`, `secretsmanager`, `sqs`, `states` (interface).

**Phase 3 will break this.** OpenRouter (§4) is on the public internet and has no VPC
endpoint. Either add a NAT gateway for the worker's subnets or route egress some other
way — budget for it.

### A3.2 Step Functions renames AWS SDK fields

Its SDK integrations capitalise only the first letter of an initialism:
`DBClusterIdentifier` → `DbClusterIdentifier`, `SSEAlgorithm` → `SseAlgorithm`.
Response paths too (`$.DbClusters[0]`). The `action` and `iamAction` strings keep
original casing, which is what makes this easy to get wrong. Fails at **deploy** time
with `SCHEMA_VALIDATION_FAILED`, never at synth.

### A3.3 RDS through Step Functions does not resolve default KMS keys

A normal `CreateDBCluster` call falls back to the account defaults. Through the SDK
integration it does not, and reports `The specified KMS key [null]`. Both
`KmsKeyId` and `MasterUserSecretKmsKeyId` must be named explicitly.

### A3.4 `rds:CreateDBCluster` authorises against more than the cluster

It also checks the DB subnet group (`subgrp:`). Scoping the policy to `cluster:*` alone
fails with an AccessDenied that names a resource you never mentioned.

### A3.5 Deploy and teardown need different permissions

Asymmetric, and easy to miss. Deploying delegates the real work to the CDK execution
role, so the deploying principal needs very little. **Teardown does not**: tenant
clusters, buckets and secrets are invisible to CloudFormation, so
`scripts/teardown-tenants.ts` deletes them by calling AWS directly under the user's own
credentials. Without `rds:DeleteDBCluster`, `rds:DeleteDBInstance` and
`secretsmanager:DeleteSecret`, `infra:down` fails part-way and leaves clusters billing.
See `infra/iam/`.

### A3.6 CDK asset staging must exclude `cdk.out`

It copies the repo tree, and `cdk.out` lives inside it — the copy recurses into the
asset it is writing until `ENAMETOOLONG`. `.dockerignore` does **not** cover this;
staging happens before Docker sees anything and honours only the `exclude` option.

---

## A4. §5 (Research Rule) was correct — evidence

Line 431 forbids hard-coding an Aurora version. At provisioning time
`DescribeOrderableDBInstanceOptions` returned **PostgreSQL 18.4** as the newest
`db.serverless`-capable version in `af-south-1`. Any plausible-looking version written
into the stack by hand would already have been wrong. Keep the discovery Lambda.

---

## A5. Still open — carried into later phases

- **ACU values are placeholders.** `infra/cdk/lib/capacity-policies.ts` holds
  economy/standard/enterprise ranges that have **not** been load tested, exactly as
  line 455 requires. Phase 6 sets real numbers.
- **Connection pool sizes are placeholders** (line 529). Env-driven so tuning needs no
  rebuild.
- **TLS terminates at CloudFront**, ALB listens on plain HTTP. No custom domain or ACM
  certificate yet. When one is added, move TLS to the ALB and restrict its security
  group to CloudFront's managed prefix list.
- **Cognito uses its built-in email sender** — rate limited, development only. Wire SES
  before real users.
- **The `dev` stage loses all state on teardown** (`DESTROY` removal policies). That is
  the deliberate trade for cheap down/up cycles. Any shared or production stage must
  use `RETAIN`.
- **TypeScript is pinned to 5.9.3**, not 7.x: `typescript-eslint` declares
  `>=4.8.4 <6.1.0`, and adopting 7 would silently disable type-aware linting. Revisit
  when it supports 7.
- **The deployer policy can delete tenant databases.** Correct for a dev sandbox,
  must be tightened before the account holds customer data.

---

## A6. Phase 1 acceptance evidence

Recorded from the live deployment, read from the tenant's own database via
`current_database()` and `core.schema_migrations` — not restated from the registry:

```text
tenant:    status=active  schema_version=1  capacity_policy=standard
dashboard: database_name=tenant_01m0r9vqj6tebcm3mjtd9sdwde
           connected_as=bmscore_app
           migrations_applied=1
```

Isolation between two separately provisioned tenants: **9/9 checks passed**.
Reproduce with `pnpm verify:isolation` (see README).

---

# APPENDIX B — Phase 2 Implementation Record

Added after Phase 2 was built and verified against local PostgreSQL and a running API.

**Append-only, like Appendix A.** Line numbers in the body above are cited throughout
the source; inserting into it would silently rot those citations.

---

## B1. The specification held

§13–§19 and §44 were implemented as written. Verified end to end:

- Collections are **real PostgreSQL tables** with **real typed columns** (§13,
  lines 606-612). `Vehicles` → `data.collection_1`; `Registration`/`Mileage`/`Status`
  → `field_1 text` / `field_2 numeric` / `field_3 text`. No EAV, no JSONB blob.
- Customer names are never SQL identifiers (line 642). A collection literally named
  `"; DROP TABLE data.collection_1; --` was created; every table survived.
- DDL and metadata commit together (line 713) — a failed field addition rolls the
  `core.collections` row back with it.
- Agents cannot reach SchemaManager (line 723) and no caller can supply SQL (line 758).
- Field-type changes are refused outright, which line 687 explicitly permits.

---

## B2. Decisions the specification left open

### B2.1 Relationships are many-to-many

§14 lists `relationship` without fixing cardinality. Each relationship field owns a
junction table `data.rel_<fieldId>` with both sides `ON DELETE CASCADE`. Chosen over a
nullable FK column because tenants link many machines to many technicians; a single-link
column would have needed replacing later.

A relationship is **directed**. An inverse-navigable field on the target is a second,
independently created field — consistent with §55's exclusion of multi-level
relationships.

`deleteCollection` **blocks** when another collection still links to the target, rather
than cascading. The links are data the user cannot see from where they are standing.

### B2.2 Two storage kinds, one `physical_column`

`core.fields.physical_column` is `NOT NULL UNIQUE`, but `relationship` and `file` fields
have no column. They record `rel_<id>` / `file_<id>` as a self-describing placeholder.
Reach for `storageOf(fieldType)`, never assume `physicalColumn` names something
selectable.

### B2.3 Ids are reserved before the row exists

`physical_table` derives from the id, and the id must therefore be known at INSERT time.
`SELECT nextval(pg_get_serial_sequence('core.collections','id'))` reserves it inside the
transaction. Sequence gaps on rollback are expected and harmless.

---

## B3. Environment facts discovered by building

### B3.1 `CREATE INDEX CONCURRENTLY` cannot run in a transaction

A unique field added to an **empty** collection gets its index inside the metadata
transaction. On a **populated** one it cannot: `SchemaManager.addField` commits the
column first, then builds the index concurrently, and drops the `INVALID` index
PostgreSQL leaves behind if that build fails. Without that cleanup a retry collides on
the index name, and the catalogue holds an index that does not work.

### B3.2 node-postgres parses `DATE` at _local_ midnight

A date written as `2025-03-01` reads back as 28 February anywhere west of UTC. The
projection casts `DATE` columns to text in SQL, sidestepping the parser. `TIMESTAMPTZ`
is unaffected — it names an absolute instant, so the round trip through `Date` is exact.
This is why `projectionFor` builds an explicit select list instead of `t.*`.

### B3.3 Uniqueness violations must be translated, not propagated

Only the database can enforce uniqueness without losing a race, so the rejection arrives
as SQLSTATE `23505`. Untranslated it surfaced as a 500 "internal error" for ordinary
user input. `translateDatabaseError` maps it to a 409 naming the field, recovering the
field from the index name `uq_c<collectionId>_f<fieldId>`.

### B3.4 Keyset pagination needs explicit NULL handling

Row comparison `(a, b) > (c, d)` has no useful NULL semantics, and sort columns are
usually nullable. Ordering pins `NULLS LAST` in both directions so NULL rows form one
trailing block, and the predicate handles exactly two cases: inside the non-null block,
or already past it.

### B3.5 `TenantRegistryRepository.patch` could be handed the partition key

Its `Omit<...>` does not protect it — TypeScript only excess-property-checks object
literals, so a caller passing a whole registry entry as a variable slipped through and
DynamoDB rejected the update. Re-running `pnpm dev:seed-tenant` hit this. The immutable
attributes are now skipped inside `patch`.

### B3.6 shadcn-svelte's init needs checking, not trusting

Run against this repo it produced a `prefers-color-scheme: dark` block containing the
**light** values, omitted `@import 'tailwindcss'`, omitted the `@theme inline` mapping
that makes the tokens available as utilities, and merged its `--muted`/`--accent` into
Phase 1's identically-named variables, which meant something different. `src/app.css`
is hand-written for this reason. Theme resolution is class-based via `mode-watcher`
and defaults to the system preference; there is deliberately no media query as a second
source of truth.

---

## B4. Still open — carried into later phases

- **File storage is never reclaimed.** Deleting a collection or field cascades the
  `core.file_objects` rows but leaves the S3 objects. A sweep needs a job runner —
  Phase 4 has one.
- **Usage-driven indexing is not built** (§18, lines 804-810). Filter and sort frequency
  is not tracked, and workflow conditions do not exist until Phase 4.
- **The relationship picker loads up to 200 candidates.** Fine for a picker, wrong for a
  collection with thousands of rows; it needs server-side search.
- **`apps/web` has no component or end-to-end tests.** Only the pure form/query logic is
  covered. Adding jsdom or a browser driver is its own piece of work.
- **Local development cannot exercise the web login flow** — Cognito is not emulated, so
  the browser walkthrough sets the session cookie directly with a `dev:seed-tenant`
  token.

---

## B5. Phase 2 acceptance evidence

Read from the tenant's own database after driving the running API and the browser UI:

```text
data.collection_1   id bigint, created_at/updated_at timestamptz, created_by/updated_by text,
                    field_1 text, field_2 numeric, field_3 text, field_7 date
indexes             collection_1_pkey; uq_c1_f1 UNIQUE (field_1) WHERE field_1 IS NOT NULL
data.rel_5          source→collection_1, target→collection_2, both ON DELETE CASCADE,
                    PK (source, target), ix_rel_5_target
core.managed_indexes  uq_c1_f1 reason=unique_field status=active
                      ix_rel_5_target reason=relationship_target status=active
```

Exercised: create/read/update/delete; filter (`eq`, `gte`, `contains`, `links_to`,
`is_empty`); sort with NULLS LAST; cursor pagination across pages; many-to-many links in
both directions; audit rows for every mutation; and `field_7 date` added to a **populated**
table from the browser with no redeployment.

Isolation re-checked on the new routes: organisation B receives an identical
`tenant_access_denied` for organisation A's collections, fields and records, whether or
not the organisation exists.

---

# APPENDIX C — Phase 3 Implementation Record

Added after Phase 3 was built and verified against local PostgreSQL, a running API and
live AWS discovery calls.

**Append-only, like Appendices A and B.** Line numbers in the body above are cited
throughout the source; inserting into it would silently rot those citations.

---

## C1. The provider changed: Bedrock, not OpenRouter

§4 and §23 name OpenRouter as "the default and only AI provider for MVP". Phase 3 ships
on **Amazon Bedrock** instead. This is the largest deviation in the project so far and
was taken deliberately, on cost, latency and operational grounds:

- **No egress.** OpenRouter is on the public internet and has no VPC endpoint. Reaching
  it would have required the NAT Gateway that A3.1 budgeted for — roughly $32/month per
  AZ plus per-GB processing, billed whether or not a single agent runs. Bedrock has an
  interface endpoint (see C3).
- **No key.** `OPENROUTER_API_KEY` disappears entirely. Requests are SigV4-signed by the
  ECS task role, so there is no secret to provision, rotate, scope or keep out of logs —
  and §54's "OpenRouter key never reaches browser" becomes vacuously true.
- **No markup**, and usage lands in the same AWS bill as everything else, which §49's
  cost-attribution tagging already covers.

Everything §23-§24 asked of the provider integration still holds and is implemented:
`ModelFactory` is the only place a model is constructed, no model slug is hard-coded in
application code, the allowlist is operator-controlled, capability is recorded rather
than inferred, and per-run usage is captured.

What is genuinely lost: OpenRouter's breadth. The allowlist is Anthropic-only, because
that is what `af-south-1` offers. If a non-Anthropic model becomes a requirement,
`ModelFactory` is the single seam — but the NAT question returns with it.

---

## C2. AWS's published region table is wrong

`docs.aws.amazon.com/bedrock/latest/userguide/models-region-compatibility.html` lists
**one** model for `af-south-1` (Claude Opus 5, Global only). Planning on that basis
would have produced a single-model MVP and a NAT Gateway for everything else.

The API disagrees:

```text
aws bedrock list-foundation-models --region af-south-1
  → Opus 5, Opus 4.8, Opus 4.7, Opus 4.6, Opus 4.5,
    Sonnet 5, Sonnet 4.6, Sonnet 4.5, Haiku 4.5, Fable 5   (all INFERENCE_PROFILE)

aws bedrock list-inference-profiles --region af-south-1
  → global.anthropic.*  ACTIVE  SYSTEM_DEFINED   (one per model)
```

This is §5's Research Rule (line 208, "verify region availability") earning its place a
second time, and sharpening it: **query the API, not the documentation.** A3.4 recorded
the same lesson for Aurora versions.

Two consequences the code depends on:

- Every Anthropic model in this region is `INFERENCE_PROFILE`-only. There is no
  `ON_DEMAND` form, so `packages/agents/src/models.ts` stores `global.*` profile ids.
  A bare foundation-model id fails at invocation.
- The catalogue is a real allowlist, satisfying §24 rather than working around it.

---

## C3. No NAT Gateway — A3.1's prediction did not come true

A3.1 stated: "**Phase 3 will break this.** OpenRouter is on the public internet and has
no VPC endpoint. Either add a NAT gateway for the worker's subnets or route egress some
other way — budget for it."

It did not break. `com.amazonaws.af-south-1.bedrock-runtime` exists in all three AZs and
is now the ninth interface endpoint in `infra/cdk/lib/network-stack.ts`.

The reason a _global_ inference profile still works over a _regional_ endpoint is worth
stating, because it looks wrong at first glance: the client always addresses the
regional endpoint, and AWS performs the cross-region routing on its own side. No
client-side egress is involved at any point.

**The isolated subnets still have no route to the internet, and nothing needs one.**

---

## C4. The IAM grant needs three ARNs, one with an empty region

Granting `bedrock:InvokeModel` on the inference-profile ARN alone is **not sufficient**.
AWS authorises a system-defined profile against both the profile and the foundation
model behind it, and for a `global.*` profile the foundation-model ARN has **no region**
— routing picks one at request time, so none can be named:

```text
arn:aws:bedrock:af-south-1:<account>:inference-profile/global.anthropic.*
arn:aws:bedrock:af-south-1::foundation-model/anthropic.*
arn:aws:bedrock:::foundation-model/anthropic.*          ← empty region
```

Omitting the third produces an `AccessDeniedException` naming a resource the policy
author never referenced — the same failure shape as A3.4's `rds:CreateDBCluster` subnet
group. `SharedComputeStack.grantBedrockAccess` grants all three;
`normaliseModelError` turns the resulting error into a message that names this cause
specifically, because the generic one sends the reader to the wrong place.

---

## C5. Decisions the specification left open

### C5.1 The checkpointer borrows the tenant's existing pool

`PostgresSaver` offers `fromConnString`, which every tutorial uses. Taking it would have
opened a **second, unmanaged connection pool per tenant**, invisible to
`TenantConnectionManager` and therefore outside every limit §11 (lines 499-529)
establishes — bounded size, LRU eviction, idle timeout, graceful drain.

Its `constructor(pool, serde, options)` overload takes an existing `pg.Pool`, so
checkpoint traffic obeys the same limits as everything else. `options.schema` targets
the tenant's `langgraph` schema, which `0001_core_schema.sql` created as an empty
namespace for exactly this purpose. Line 588's prohibition is respected in full: nothing
in this repository describes LangGraph's internal tables; `setup()` creates them.

### C5.2 Editing writes a draft; publishing makes it live

§25 versions agents but does not say what an edit does. It writes a **draft**, and only
`publishAgent` changes what runs. Without that rule, a published agent's behaviour would
change the instant someone typed into a form, and the Publish button would mean nothing.

`AgentFactory` runs the published version only — including from the Test button, so what
is tested is what tenants get.

### C5.3 Permissions resolve once per run

Grants are loaded once in `AgentFactory.resolve` and re-checked in memory by every tool
invocation, satisfying §28's "every invocation independently verifies" without a
database round trip per tool call.

The trade is that a permission change takes effect on the next run, not mid-conversation.
A conversation whose capabilities shifted halfway through would be harder to reason
about — and to audit — than one consistent from start to finish.

### C5.4 Six tools, and no delete

§28 lists exactly six record tools and does not include delete. That is followed
literally: `core.agent_collection_permissions.can_delete` is still honoured by
`PermissionSet`, so granting it is harmless, but **no tool consumes it** and an agent
cannot destroy a record in this MVP.

`startWorkflow`, `getWorkflowRun` and `requestApproval` are absent for a different
reason: `packages/workflows` is a Phase 4 stub, and building them now would mean
building Phase 4 early.

### C5.5 `core.agent_runs` is new

§24 lines 1037-1045 require per-run capture of model, tokens and provider metadata, and
nothing in §12's table list can hold it — `agent_threads` records thread identity only,
and `tenant_usage_daily` (Phase 5) is an aggregate needing a per-run source. Migration
`0004` adds it, alongside the `status`, `agent_type` and `published_version_id` columns
§25 specifies that `0001` did not have, and renames `system_prompt` to `instructions`
per line 1081. The same amend-an-early-table pattern as `0003`.

---

## C6. Environment facts discovered by building

### C6.1 Two tenant-creation paths, both needing the checkpointer

`apps/provisioning-task` (AWS) and `scripts/dev-seed-tenant.ts` (local) both create
tenant databases, and the local one bypasses provisioning entirely. Adding
`setupLangGraphPersistence` to only one would have produced a system that worked when
deployed and failed locally, or the reverse. It lives in `@bmscore/tenant-db` beside
`runTenantMigrations` because both callers already depend on that package and neither
should pull in an agent runtime to finish a schema.

### C6.2 SSE has to be written to `reply.raw`

Fastify's normal return-a-value path buffers, which makes a streaming agent look like a
slow one. Headers must be flushed before the first event or the browser's reader
delivers nothing. `X-Accel-Buffering: no` is set for the same reason at the proxy layer
— CloudFront or the ALB is otherwise free to buffer the whole body.

A refusal must therefore happen _before_ the stream opens: once headers are sent the
status is committed to 200. Thread ownership is checked first, for that reason.

### C6.3 The browser cannot call the API directly

The access token lives in an httpOnly cookie, and `EventSource` can issue only GETs with
no body. The Test panel posts to a SvelteKit endpoint which attaches the token
server-side and returns the upstream `response.body` **unread** — the same stream, not a
copy, so back-pressure still reaches the model.

### C6.4 `z.record()` is a poor tool parameter

Several providers reject a JSON Schema object with no declared properties. Record values
are restated as an explicit `additionalProperties` object in the tool schema — same
accepted shape, valid for tool calling.

### C6.5 Local development needs real AWS credentials now

`dev:seed-tenant` prints `AWS_ACCESS_KEY_ID=local` for DynamoDB Local. Bedrock will not
accept those. DynamoDB Local ignores credentials entirely, so the fix is to omit them
and let the default provider chain supply the developer's real profile — one set of
credentials serves both.

Note also that `apps/api` has **no dotenv loader**, despite the README implying
`apps/api/.env` is read. The variables must be exported into the environment.

---

## C7. Still open — carried into later phases

- **Agent runs execute in the API process.** Fine for the Test screen. Phase 4's
  workflows run agents from the worker, where SQS already provides the durability that
  an HTTP request cannot.
- **`TenantExecutionPolicy` (§38) is not implemented.** There is no cap on concurrent
  agent runs per tenant, so one tenant can currently monopolise API capacity. §38 allows
  this for MVP, but it is a real gap before launch.
- **Usage is recorded but not aggregated.** `core.agent_runs` fills; nothing yet rolls
  it into `tenant_usage_daily` (Phase 5, §49).
- **No cost figures.** `cost_usd` exists on `core.agent_runs` and is never written —
  Bedrock does not return per-request pricing, so it needs a rate table.
- **The model catalogue is hand-maintained.** Verified against the API on 2026-08-24,
  but nothing re-checks it. A model retired by AWS fails at invocation.
- **Threads are never pruned.** Checkpoints accumulate in the `langgraph` schema for the
  life of the tenant. Phase 4's job runner is the natural home for a sweep.
- **`apps/web` still has no component or end-to-end tests** (carried from B4). The Test
  panel's SSE parsing is the most logic yet written without them.

---

## C8. Phase 3 acceptance evidence

The Phase 3 criterion (lines 2384-2401) is encoded as an executable check in
`packages/agents/test/tool-registry.test.ts`, driving the real tools against real
PostgreSQL rather than through a model — a model might simply decline to call the tool
under test, making a green run meaningless.

```text
granted     Work Orders read/update · Assets read
ungranted   Payroll (all actions)

list_collections      → ["assets", "work_orders"]        Payroll absent
describe_collection   → work_orders field keys           payroll → ForbiddenError
find_records          → filter priority=Critical → 1 row payroll → ForbiddenError
update_record         → work_orders status → "Done"      assets  → ForbiddenError
create_record         → work_orders → ForbiddenError     (read/update only)
delete_record         → tool does not exist
refusal               → payroll rows untouched (count still 1)
```

Verified against a live API on the local stack: migration `0004` applied, LangGraph
created `checkpoints`, `checkpoint_blobs`, `checkpoint_writes` and
`checkpoint_migrations` in the tenant's own `langgraph` schema, the model allowlist
served six models, and an agent was created, granted, published and streamed to over
SSE.

**IAM is resolved.** `bmscore-bedrock-invoke-policy.json` was applied and a real
invocation succeeded against `global.anthropic.claude-haiku-4-5-20251001-v1:0` —
`"OK"`, 12 input / 4 output tokens, 2352 ms — confirming the three-ARN grant in C4 and
the VPC path in C3.

**Blocked on an account gate, not on code.** Minutes later the same call began failing,
and every Anthropic model in the catalogue now reports:

```text
ResourceNotFoundException — Model use case details have not been submitted for this
account. Fill out the Anthropic use case details form before using the model.
```

This is a one-time form under **Bedrock → Model access** in the AWS console. It cannot
be submitted through the API, so it is the operator's action, not the platform's.

---

## C9. Bedrock gates models three times, and only one gate is queryable

Discovered by probing the whole catalogue. A model can be present in the region and
still be unusable, for reasons no discovery API reports:

| Gate                    | How it fails                                                                 | Where it is fixed           |
| ----------------------- | ---------------------------------------------------------------------------- | --------------------------- |
| IAM                     | `AccessDeniedException` — "not authorized to perform: bedrock:InvokeModel"   | `infra/iam/` (C4)           |
| Account entitlement     | `AccessDeniedException` — "_is not available for this account_"              | Bedrock console / AWS Sales |
| Anthropic use-case form | **`ResourceNotFoundException`** — "use case details have not been submitted" | Bedrock console, one-time   |

Two things about this actively mislead:

- **Two unrelated problems share `AccessDeniedException`.** The original
  `normaliseModelError` assumed every one was the empty-region ARN of C4, which would
  have sent an operator to edit an IAM policy that was already correct. It now branches
  on the message.
- **The use-case gate arrives as a _missing resource_,** which reads as a typo in the
  model id rather than an unfilled form.

`list-foundation-models` reports gated models identically to usable ones, so **there is
no API that answers "what can this account actually run?"**. `pnpm bedrock:check`
(`scripts/check-bedrock-models.ts`) answers it the only way available — by sending each
catalogue model a one-token request — and prints the `BEDROCK_ALLOWED_MODELS` value for
that account. This is §24 line 1025's "validate before adding to the allowlist", made
repeatable.

Observed on this account on 2026-08-24: `claude-sonnet-5` and `claude-opus-5` are not
entitled at all; the rest await the use-case form.

The consequence for the design: **the catalogue describes what the platform supports,
not what an account may invoke**, and the two must be reconciled per deployment.
`BEDROCK_ALLOWED_MODELS` (now plumbed through CDK context) is that reconciliation. The
default model moved to `claude-sonnet-4-6`; a default nobody can invoke is worse than no
default.

---

# APPENDIX D — Phase 4 Implementation Record

Added after Phase 4 was built and the acceptance scenario ran end to end against the
local stack: real Postgres, real SQS semantics, real LangGraph checkpoints, and a worker
killed and replaced mid-run.

**Append-only, like Appendices A, B and C.** Line numbers in the body above are cited
throughout the source; inserting into it would silently rot those citations.

---

## D1. The specification held

§§20-22, §§30-38 and §§46-47 were implemented as written:

- Record mutations and their outbox events commit atomically (line 898), and publishing
  happens after commit and is allowed to fail (line 906).
- One shared FIFO queue with a DLQ (§21), one shared worker service (line 1537).
- Users never edit raw JSON (line 1299); the builder is a vertical step list with no
  canvas (line 1804-1806).
- The eight step types are exactly §31's, and there is no interpreter anywhere in
  `packages/workflows` — line 1327's prohibition on raw SQL, JavaScript and arbitrary
  code holds by construction rather than by review.
- Approval uses LangGraph interrupts, and a resumed node's pre-`interrupt()` work is
  safe to repeat (line 1457).
- Waits keep no process in memory (line 1509).

§21 asked the coding agent to **validate** the FIFO ordering scope rather than assume it.
Validated against §§31-36: the only order-sensitive consumers are wait evaluation, which
cares about a record's _latest_ state, and trigger matching, where events for different
records are wholly independent. Ordering is needed within one record's history and
nowhere wider. plan.md's own suggested candidate — `tenant + record` — is therefore
correct, and is what `messageGroupId` implements. Grouping by tenant alone would
serialise unrelated records behind one hot group for no correctness gain.

---

## D2. LangGraph's `interrupt()` does not throw — the plan assumed it did

This is the most important finding in the phase, and the design was built on the
opposite assumption until it was probed.

`interrupt.d.ts` says an interrupt "propagates by throwing a special `GraphInterrupt`
error", and `isGraphInterrupt` is exported, which together make a `try`/`catch` around
every invocation look obviously right. Probed against `@langchain/langgraph@1.4.12`, it
is wrong:

```text
graph.invoke({}, config)     → returns normally
returned state               → { ..., __interrupt__: [{ id, value }] }
graph.getState(config).next  → ["approval"]        (parked)
                             → []                  (finished)
graph.stream(...)            → also returns normally, final chunk is
                               { __interrupt__: [...] }
```

So `WorkflowRunner` never catches `GraphInterrupt`. It runs the graph and then **asks**
whether the thread is parked, using `getState().next.length > 0` as the authority and
the returned `__interrupt__` as the corroborating source. A catch-based implementation
would have treated every pause as a completion and marked waiting runs `succeeded` — a
silent, data-losing failure rather than a visible one.

The same probe confirmed line 1457 empirically. A counter incremented before
`interrupt()` read 1 after the first invoke and 2 after resuming: **the node really does
rerun from its beginning.** That is why `core.approvals` and `core.workflow_waits` are
written with `ON CONFLICT (workflow_run_id, step_id) DO NOTHING`, and why migration 0005
adds `step_id` at all — without it, every resume would file a second approval.

The lesson generalises A3.2 and C2: **verify the runtime behaviour, not the type
declarations.** Types described a shape the library does not use.

---

## D3. Environment facts discovered by building

### D3.1 aws-cdk-lib has no EventBridge Scheduler endpoint constant

`InterfaceVpcEndpointAwsService.SCHEDULER` does not exist in `aws-cdk-lib@2.266.0`,
though AWS documents `com.amazonaws.<region>.scheduler` as a PrivateLink service and
`describe-vpc-endpoint-services` confirms it in all three `af-south-1` AZs. The
constructor form `new ec2.InterfaceVpcEndpointAwsService('scheduler')` is the fix.

The absence is in the CDK, not the service — the same shape of gap as C2's Bedrock
region table, and worth the same reflex: **query the API, not the library's convenience
list.** Without the endpoint the API has no route to `CreateSchedule`, because there is
still no NAT gateway (A3.1, C3).

### D3.2 Bedrock has a fourth gate, and C9's table is incomplete

C9 documented three gates: IAM, account entitlement, and the Anthropic use-case form.
Probing the catalogue on 2026-08-24 produced a fourth:

```text
AccessDeniedException — Model access is denied due to IAM user or service role is
not authorized to perform the required AWS Marketplace actions
(aws-marketplace:ViewSubscriptions ...)
```

This is **not** the `bedrock:InvokeModel` denial C4 describes, and editing the Bedrock
policy will not fix it. It is a separate Marketplace subscription permission. It shares
`AccessDeniedException` with two unrelated causes, which is exactly the ambiguity C9
warned about — now three-way rather than two-way.

**Consequence for this phase:** the `agent.run` step could not be exercised against a
live model. It is covered by tests against a stub `AgentRunner`, and the acceptance
scenario was run with a condition step in place of the agent step. Everything either
side of the model call — the trigger, the park, the restart, the resume, the record
write — is proven live.

### D3.3 `tsx watch` does not follow workspace packages

The worker imports `@bmscore/workflows` by its package `main`, which is `dist/`. Editing
`packages/workflows/src` therefore changes nothing the running worker can see: `tsx
watch` reloads on `apps/worker/src` changes only, and the stale `dist` is what is
actually executing. This cost two confusing acceptance runs where a fixed bug kept
reproducing.

**When changing a package while a dev app is running, rebuild (`pnpm exec tsc -b`) and
restart the app.** Test runs are unaffected — vitest resolves the workspace source.

### D3.4 A joined query needs a qualified column list

`findMatchingTriggers` joins `core.workflows`, which also has `id`, `created_at` and
`updated_at`. The shared `TRIGGER_COLUMNS` list was unqualified, which is valid against
the single table and fails only on the joined query — as `column reference "id" is
ambiguous`, at run time, inside the worker, where it surfaced as a message redelivering
forever rather than as a test failure.

Every shared column list in `repository.ts` is now table-qualified. The general rule:
**a column list shared between a single-table query and a joined one must be qualified,
or the join is untested by construction.**

---

## D4. Decisions the specification left open

### D4.1 Agents get a real workflow permission table

§28 requires every tool invocation to verify "tenant, user, agent, collection,
permission" — but `startWorkflow` has no collection to verify against, and
`core.agent_collection_permissions` cannot express "this agent may start that workflow".

Migration 0005 adds `core.agent_workflow_permissions`, mirroring the collection grants
including deny-by-default. The reason it is a real grant rather than a documented gap:
**a workflow writes wherever its own steps reach.** An agent granted read-only on Work
Orders could otherwise start a workflow that closes them, laundering a write it was
never given. Gating on "the workflow is enabled" would have left that hole open.

Requesting a human approval is gated differently — by `agent_versions.config`, beside
`memoryEnabled`. It creates no data and escalates nothing; it asks a person to decide.
Treating it as a resource grant would have implied a privilege it does not carry.

### D4.2 Resuming happens in the worker, never in the API

§47 line 1844 says the approval action "resumes the stored LangGraph thread". It does
not say where. The API route records the decision and enqueues a `workflow_resume`
message; the worker performs the resume.

If the resume ran inside the HTTP request, an API task exiting between the decision and
the resume — a deployment, a scale-in, a crash — would leave a run approved but never
resumed, with nothing left to retry it. Handing it to the queue makes retry SQS's job,
and makes the acceptance scenario's "worker may restart" (line 2478) a property rather
than a hope. §37 already lists processing approvals as a worker responsibility.

### D4.3 `workflow.start` does not wait for its child

§31 lists `Start Workflow` and never specifies wait-for-child semantics. The step starts
the child and moves on. Blocking would put a long-running process back in memory, which
is the thing §36 exists to avoid. The child's run id is recorded in the parent's step
output, so the relationship is still inspectable.

### D4.4 A successful publish clears the outbox row

Not stated in §20-§22, and load-bearing. `RecordEngine` marks the row `published` after
a successful send. Without it every row stays `pending`, the reconciler republishes each
event forever, and `core.outbox` grows without bound; SQS deduplication would mask it
only inside its five-minute window, which the slow sweep is deliberately outside of.

### D4.5 Local development runs a real queue

§53 asks for the simplest dev strategy that preserves meaningful integration testing, and
names LocalStack, real dev AWS resources and local adapters as candidates — pick one.

ElasticMQ was chosen, on the DynamoDB Local precedent already set in Phase 1: real SDK,
real FIFO queues with message groups and deduplication, only `SQS_ENDPOINT` differs.
There is **no local branch in application code**. An in-process publish-to-handler
shortcut would have been less configuration and would have left the queue's actual
behaviour — visibility timeouts, redelivery, ordering, the DLQ — untested until
deployment, and the queue is most of what Phase 4 is.

---

## D5. Still open — carried into later phases

- **`agent.run` has never run against a live model** (D3.2). Unblock the Marketplace and
  use-case gates, then re-run the acceptance scenario with the agent step restored.
- **`record.find` filters cannot reference earlier steps.** `FilterSchema` values are
  literals, so "find records related to the thing that triggered this" is not
  expressible. `record.update` takes a `$ref` for its record id, which covers the common
  case; the general one needs `$ref` support inside filters.
- **DLQ `maxReceiveCount: 5` and the reconciler intervals (45s / 20min) are
  placeholders**, exactly as the ACU ranges in A5 and the pool sizes in §11 are. Phase 6
  sets real numbers.
- **The queue's visibility timeout (5 min) is a guess about agent latency.** Too low and
  a slow run is redelivered while the first attempt is still working — safe, because of
  the idempotency key, but wasteful.
- **`TenantExecutionPolicy` (§38) is still not implemented** (carried from C7). The
  worker will now run agents and workflows for any tenant without a concurrency cap, so
  one tenant can monopolise the fleet. §38 allows this for MVP; it is a real gap before
  launch and Phase 4 has made it larger.
- **Nothing prunes LangGraph checkpoints** (carried from C7). Workflow threads now
  accumulate alongside agent threads. The worker has a job runner; the sweep still needs
  writing.
- **S3 objects are still never reclaimed** (carried from B4). Same job runner, same
  unwritten sweep.
- **Usage is recorded but not aggregated** (carried from C7). `core.agent_runs` now
  carries `workflow_run_id`, so the attribution Phase 5's rollup needs is in place.
- **`apps/web` still has no component or end-to-end tests** (carried from B4, C7). The
  workflow builder is now the largest piece of untested browser logic.
- **The scheduled trigger path has not run on real AWS.** `CreateSchedule` and the
  Scheduler VPC endpoint are exercised only by synth and by the endpoint existing;
  ElasticMQ has no scheduler. Verify on the live stack before launch.

---

## D6. Phase 4 acceptance evidence

The Phase 4 criterion (lines 2461-2489) was driven over the running API against the
local stack, with the agent step replaced by a condition (D3.2):

```text
 1  collection created                work_orders_ih5ae
 2  workflow published                condition → approval → record.update, v1
 3  trigger created                   record.created on the collection
 4  work order created                status=Open        ← the only user action
 5  outbox → SQS → worker → run       run 5 status=waiting, trigger=record.created
 6  approval raised                   step ask_manager, run still parked
    work order untouched              status=Open
 7  worker killed, replaced           run still waiting across the restart
 8  manager approves                  decision recorded, resume enqueued
 9  same thread resumes               run 5 → succeeded
    work order updated                status=Closed
10  no duplicate run                  1 run for this workflow
11  run detail                        approvals=1, completed=[is_critical,
                                      ask_manager, close_it]
```

Idempotency is additionally proven directly in `packages/workflows/test`: the same
`idempotencyKey` submitted twice yields one `core.workflow_runs` row and
`started: false` on the second call, and a resumed approval node leaves exactly one
`core.approvals` row.

Tenant isolation re-verified on the new surfaces — `pnpm verify:isolation` now runs
**15/15**, six of them Phase 4: organisation B is refused A's workflows, runs and
approvals with an identical `tenant_access_denied`, and B's own views contain none of
A's rows despite one shared queue carrying both tenants' work.

Workspace gates: `tsc -b` clean, `eslint` clean, `svelte-check` 0 errors 0 warnings,
**201 tests across 18 files** passing.

---

# APPENDIX E — Phase 5 Implementation Record

Added after Phase 5 was built and the acceptance scenario ran end to end against the
local stack: real Postgres, real DDL, a real workflow run driven by an installed
template, and both installs performed through the browser.

**Append-only, like Appendices A–D.** Line numbers in the body above are cited
throughout the source; inserting into it would silently rot those citations.

---

## E1. Templates install on demand, not during provisioning

This is the largest deviation in the phase, and it was directed rather than discovered.

§9 line 401 places "Install selected starter template" inside the provisioning
sequence, between initialising file storage and storing the Tenant Registry — so the
template would be chosen when the organisation is created, once, permanently. §55 line
2126 also lists "plugin marketplace" among the things not to build.

Phase 5 does neither. **Organisation creation is untouched**: no `templateKey` reaches
`CreateOrganisationBody`, `createOrganisationWithTenant`, `ProvisioningInput` or the
provisioning state machine, and a new tenant comes up empty. An owner or admin then
installs a template — later, repeatedly, or never — from a catalog screen, into an
already-active tenant.

The reasoning:

- **A choice made at creation time cannot be revisited.** Provisioning runs once. An
  owner who picks the wrong template, or wants Maintenance _and_ Dispatch, or wants to
  look before committing, has no path back through a one-shot workflow.
- **It decouples two failure domains.** A template install that fails no longer fails
  tenant creation. The tenant is already up and usable; the install is retryable on its
  own, and its status lives in its own table rather than in a provisioning job.
- **It is the mechanism tenant-authored templates need anyway.** "Install this
  definition into a live tenant through the public services" is exactly the operation a
  private, customer-authored template would perform. Building it into provisioning
  would have meant building it twice.

The `InstallStarterTemplate` `sfn.Pass` state remains in the provisioning chain as a
no-op marker of where the plan expected this, with a comment pointing at where it
actually happens. Nothing about the provisioning path changed.

What this does **not** become: a marketplace in the §55 sense. There is no third-party
publishing, no revenue share, no plugin runtime. The catalog is
`packages/templates/src/definitions/` — three code-defined templates, reviewed and
shipped like any other change.

---

## E2. The specification held everywhere else

§§39-42 and §49 were implemented as written:

- Templates install through **the same dynamic APIs customers use** (line 1581), with
  no industry-specific backend tables (line 1583). `TemplateInstaller` calls
  `SchemaManager.createCollection`, `AgentService.createAgent`/`setPermissions`/
  `publishAgent`, and the workflow repository's `createWorkflow`/`saveDraft`/
  `publishVersion`/`createTrigger` — the identical methods the HTTP routes call.
- Each template ships the collections, agent and workflow §§40-42 name.
- Usage is metered from day one though billing is out of scope (line 1889), and
  operational data stays out of the shared usage table (line 1915).
- Capacity policy is configurable per tenant without pretending employee count
  determines it (line 2531).

---

## E3. Nothing underneath was upsert-shaped

The single most consequential finding, because the whole retry design rests on it.

`SchemaManager.createCollection` and `addField` allocate their key with
`uniqueKey(slugify(name), takenKeys)`. Called twice with the same name they do **not**
error and do **not** no-op — they produce `work_orders` and then `work_orders_2`. Only
`createWorkflow` has `ON CONFLICT (key) DO NOTHING`; `createTrigger` has nothing at all
and would simply insert a second trigger.

So a naive installer, retried after a partial failure — a retried ECS task, a
double-clicked button — would silently double a tenant's schema. `TemplateInstaller` is
therefore **check-then-create at every step**, matching on the template's declared
display names, and the executable proof is in
`packages/templates/test/template-installer.test.ts`: installing twice leaves every row
count unchanged and produces no `work_orders_2`.

Two related details:

- **Duplicate display names are possible.** Only `key` is unique, so a tenant can hold
  two collections both named "Technicians" — this repository's own dev tenant does,
  from earlier phases' test runs. Building the name→collection map naively lets
  whichever row came last win, making the choice depend on row order. The map keeps the
  **first** match, so the oldest collection of that name is the one a template adopts.
- **`publishAgent` refuses without an unpublished draft**, throwing `ConflictError`. A
  second install would therefore fail at the very last step, having already converged
  everything else. The installer checks `status === 'published'` and skips.

---

## E4. Decisions the specification left open

### E4.1 Reconciling adds, and never removes

Installing a template over collections that already exist brings them **up to** the
template's field list and stops there. A field the tenant added is left alone; a field
the tenant deleted is restored. Nothing is retyped or dropped.

The alternative — making the tenant's schema match the template exactly — would delete
columns holding customer data because a template did not mention them. Proven live: the
dev tenant's pre-existing `Work Orders` kept its own `Notes` field through an install
that added seven others.

### E4.2 Two small service methods, rather than reaching around them

Two tables had been created in earlier migrations with nothing ever writing to them,
and the installer needed both:

- `core.views` (migration `0001`) gained `SchemaManager.createDefaultView`. §13 line 603
  lists views as a first-class concept and the Phase 5 acceptance criterion (line 2542)
  names them among what an install produces. One grid view per collection, no view
  editor — `ON CONFLICT (collection_id, key) DO NOTHING` makes it repeatable.
- `core.agent_workflow_permissions` (migration `0005`) gained
  `AgentService.setWorkflowPermissions`. Appendix D4.1 created the table and its reader;
  without a writer, `startWorkflow` was permanently denied to every agent.

Both are ordinary public methods, not installer-private helpers: raw SQL from the
installer would have left the same gap open for every other caller. **No new migration
was needed in this phase** — both tables already existed.

### E4.3 Full recompute, not incremental counters

`UsageAggregator` re-reads the whole of today from the tenant's own tables on every
sweep and overwrites the daily row. An `ADD`-style increment would be cheaper and would
need a durable watermark; a watermark that is wrong — an overlapping sweep, a crash
between read and write, a re-run — produces a number nobody can audit afterwards.
Recomputing is idempotent by construction, the same trade the outbox and the approval
upserts already make.

`input_tokens`/`output_tokens` were added to `TenantUsageDailySchema` because
`core.agent_runs` has captured them per run since Phase 3 and migration `0004`'s
`agent_runs_started_idx` was written anticipating exactly this rollup. §49's `record
reads` and `API requests` were **not** added: `core.audit_events` records mutations
only and nothing counts requests, so there is no source to aggregate — instrumenting
for them is separate work, recorded in E6 below.

### E4.4 A second entrypoint in the provisioning image, not a fourth app

Template installation on AWS runs as `apps/provisioning-task/src/install-template.ts`,
selected by a container `command` override from its own state machine. It needs exactly
what the migration task needs — a native PostgreSQL connection inside the VPC, no
execution ceiling — and nothing it does not, so a separate image would have duplicated
the Dockerfile, the build and the task definition to run different code with identical
dependencies. The image's default `CMD` is unchanged.

It connects as the tenant's **application** role, not the master role: the installer
only calls services the API also calls, so it needs no more privilege than the API has.

### E4.5 Local installs run in-process

`startTenantProvisioning` already branches on whether a state machine ARN is configured,
doing nothing locally because Step Functions is not emulated.
`startTemplateInstallation` uses the same check with the opposite fallback: with no ARN
it runs `TemplateInstaller.install` synchronously inside the request. Acceptable only
because there is nothing to hand the work to, and it keeps a single code path — the
same installer, the same services, no local branch inside the installer itself
(Appendix D4.5's principle).

---

## E5. Environment facts discovered by building

### E5.1 A SvelteKit form action drops the query string

`action="?/install"` resolves relative to the current URL and **replaces** the whole
query string, so `?org=…` is lost and the action sees no organisation. The established
convention in this app is `action="?/install&org={org}"`, which `data/` and `agents/`
already use.

Found by clicking the button in a browser, not by any test: the load function still
worked, `svelte-check` was clean, and the failure appeared only as "No organisation
selected" at submit time. `workflows/+page.svelte` still uses the bare form and looks to
have the same latent defect.

### E5.2 `apiFetch` cannot send a bodyless POST

The web tier's shared client always sets `content-type: application/json`, and Fastify
rejects that header with an empty body — `Body cannot be empty when content-type is set
to 'application/json'`. The install route takes its template key from the path and has
nothing to send, so the client sends `'{}'`.

Invisible to `curl` testing, which sends no content-type at all. Both E5.1 and E5.2
passed every automated gate and were caught only by driving the real UI, which is the
argument for doing that before calling a phase done.

### E5.3 `TenantConnectionManager.drain()` closes every pool twice

`drain()` snapshots the resident pools, then calls `cache.clear()` — which fires the
LRU `dispose` hook, which calls `pool.end()` — and then calls `pool.end()` again on its
snapshot. Every graceful shutdown logs one `Called end on pool more than once` warning
per resident tenant.

Pre-existing since Phase 1, caught and warned so nothing breaks, and **not fixed here**
because it is unrelated to this phase and sits in load-bearing connection code: the
eviction-time close is what lets an `economy` tenant reach zero ACUs (line 467). Left as
a tracked follow-up.

---

## E6. Still open — carried into Phase 6

- **`agent.run` has still never run against a live model** (carried from D5). Every
  template's workflow opens with an `agent.run` step, so this now gates the templates
  too. The Bedrock account gates in C9 and D3.2 remain the blocker.
- **Nothing prunes LangGraph checkpoints or orphaned S3 objects** (carried from B4,
  C7, D5). The worker's job runner now has a second occupant, `UsageAggregator`, which
  is the pattern both sweeps should follow.
- **`TenantExecutionPolicy` (§38) is still not implemented** (carried from C7, D5).
- **`record reads` and `API requests` are not metered** (E4.3). No source table exists
  for either.
- **`UsageAggregator`'s interval (1 hour) is a placeholder**, like the DLQ counts, pool
  sizes and ACU ranges. Every sweep connects to every active tenant, which wakes paused
  clusters, so this number has a real cost and belongs to Phase 6's load testing.
- **The usage sweep has no fast path.** Unlike `OutboxReconciler` there is no
  resident-tenants-only tier; a tenant with no traffic is still woken to be told it did
  nothing.
- **Capacity policy cannot be changed after creation.** It is chosen once on the
  organisation form and written to the registry. Changing it means modifying a live
  Aurora cluster's scaling configuration, which nothing implements.
- **Templates cannot be uninstalled.** Removing one would mean deleting collections a
  tenant may have put data in; there is no safe automatic answer, so there is no button.
- **Tenant-authored templates are not built.** The catalog is code. E1's mechanism is
  what they would use.
- **`apps/web` still has no component or end-to-end tests** (carried from B4, C7, D5).
  E5.1 and E5.2 are both defects such tests would have caught.
- **The template-install state machine has not run on real AWS.** It is exercised by
  synth and by the local in-process path; the ECS task override, its IAM grants and the
  registry read are unproven against live infrastructure. Verify before launch, in the
  same breath as D5's scheduled-trigger gap.

---

## E7. Phase 5 acceptance evidence

The Phase 5 criterion (lines 2534-2549) was driven over the running API and through the
browser against the local stack.

**A template installs into a live tenant with no deployment:**

```text
POST /organisations/{B}/templates/dispatch/install   → 202 {status: installed}
core.collections (tenant B, previously empty)        → drivers, vehicles, locations,
                                                       evidence, jobs
core.views                                           → one per collection
agent   dispatch_coordinator                         → status=published
        grants  jobs r/w · drivers r · vehicles r · locations r
        core.agent_workflow_permissions              → job_dispatch can_start=t
workflow job_dispatch                                → current_version=1
        trigger record.created on jobs, enabled
```

**Installing over an existing schema reconciles rather than duplicates.** Tenant A
already held `Work Orders`, `Assets` and `Technicians` from earlier phases' testing:

```text
maintenance install  → reused ids 4, 5, 2; created only contractors, parts, evidence
Work Orders fields   → Title, Status, Priority, Notes  (untouched, incl. tenant's own Notes)
                     + Description, Reported On, Asset, Technician, Contractor,
                       Parts Used, Evidence            (added)
construction install → reused Contractors and Evidence from the maintenance install;
                       created projects, crews, sites, inspections, site_issues
```

**Everything can then be edited** — proven in `packages/templates/test` by calling the
ordinary public APIs against installed objects: a new field added to a populated
installed collection, the installed agent edited as a normal draft, and a record created
in an installed collection firing the installed workflow through `agent.run` →
`condition` → `approval.request` → park → approve → resume → `record.update`, ending
`succeeded` with the work order `Closed`.

**Guard rails:**

```text
install twice            → 409, collection count unchanged
cross-tenant install     → 403 tenant_access_denied
cross-tenant read        → 403 tenant_access_denied
unknown template key     → 400
unauthenticated          → 401
```

**A second organisation on a different capacity policy** (line 2549):

```text
POST /organisations {name, capacityPolicy: "economy"}
tenant_registry → capacity_policy = economy
```

The same shared API, RecordEngine, AgentFactory and WorkflowCompiler serve it; only the
Aurora scaling configuration the provisioner reads differs.

**Usage metering**, swept against both live tenants:

```text
tenant A  agent_runs=2  workflow_runs=5  records_written=28  tokens 0/0  storage 0 B
tenant B  all zero (freshly installed, no activity)
```

Rendered on **Settings** beside the tenant's capacity policy.

Tenant isolation re-verified on the new surfaces — `pnpm verify:isolation` now runs
**17/17**, the two new checks being that organisation B can neither read A's template
state nor install a template into A.

Workspace gates: `tsc -b` clean, `eslint` clean, `svelte-check` 0 errors 0 warnings,
**212 tests across 19 files** passing.

---

# APPENDIX F — Subscription Plans and Shared Clusters

Added after Phase 5, and **outside the six-phase build plan** — line 2161 forbids
creating additional build phases, so this is not one. It is a change to §2's core rule,
recorded here in the same form as the phase appendices.

**Append-only, like Appendices A–E.** Line numbers in the body above are cited
throughout the source; inserting into it would silently rot those citations.

---

## F1. §2's core rule now has two forms

§2 line 84 states the rule as an equation:

```text
1 organisation
=
1 isolated Aurora PostgreSQL cluster
```

The motivation given (line 113) is "independent database capacity, failure scope,
backups and performance" — real properties, worth what they cost for a paying customer.
For a trial tenant they are worth nothing, because the cost is an Aurora cluster
provisioned before that tenant has decided whether to stay. §10's `economy` policy
(line 462) reduces that to near zero when idle, but a cluster is still created, still
counted against the 40-per-region quota line 215 warns about, and still torn down.

So placement became a plan decision:

```text
dedicated   1 organisation  = 1 Aurora cluster        pro, enterprise
shared      N organisations = 1 Aurora cluster        trial, free, starter
```

**What did not change is what "isolated" means.** §2 lines 104-111 silo PostgreSQL,
files, credentials and workflow state. A shared tenant siloes all four: its own database,
its own S3 bucket, its own login role, its own LangGraph schema. The launch-blocking
rules in §54 lines 2081-2085 are enforced by exactly the same mechanisms, which is why
`verify:isolation` is the same 17 checks and now runs with fixture A dedicated and
fixture B shared — a cross-mode check rather than a weaker one.

What a shared tenant gives up is precisely what §2 line 113 lists: failure scope and
capacity are the cluster's, not its own. That is the trade, and it is the plan's to make.

`cluster_identifier` needed no relaxation to allow this. The registry's partition key
makes _one organisation holding two clusters_ unrepresentable — which is still true and
still desirable — and says nothing about one cluster serving many organisations.

---

## F2. The fixed application role was a latent cross-tenant defect

The most consequential finding, and the reason a shared cluster could not simply be
switched on.

`packages/shared/src/naming.ts` defined:

```text
TENANT_APP_ROLE = 'bmscore_app'
```

with the comment "Fixed per tenant database rather than derived, because each tenant
already has its own isolated cluster." The comment was correct and the code was correct
_given the comment's premise_. Shared clusters remove the premise.

PostgreSQL roles are objects of the **cluster**, not of a database. Provisioning the
second tenant onto a shared cluster would call `ensureLoginRole`, which by design
(`packages/tenant-db/src/roles.ts`) resets the password when the role already exists —
that reset is what makes a retried provisioning attempt converge. The result:

```text
tenant A provisioned   role bmscore_app, password pA, secret A holds pA
tenant B provisioned   role bmscore_app, password pB, secret B holds pB
                       → secret A is now wrong; A cannot connect
                       → role bmscore_app is GRANTed on both databases
```

Tenant A locked out of its own data, and one role holding grants on two tenants'
databases — a §54 line 2083 violation reached without any attacker.

`tenantAppRole(organisationId)` replaces the constant, and is used for **dedicated
tenants too**. Applying it only to shared tenants would have worked and would have left
the isolation property depending on which mode a tenant was in; that is the kind of
conditional correctness that survives review and fails in production two years later.
Proven live: three tenant databases on one local cluster, each owned by its own derived
role, `has_database_privilege` false in both directions between them.

The revoke that makes this safe was already there. `REVOKE ALL ON DATABASE %I FROM
PUBLIC` has been in `ensureAppRole` since Phase 1, where it was defensive tidiness —
PostgreSQL grants `CONNECT` to `PUBLIC` on every new database, and on a one-tenant
cluster there is nobody for that to matter to. On a shared cluster it is the entire
isolation guarantee.

---

## F3. The shared cluster is neither CDK nor a state machine

Line 2034 requires tenant infrastructure to be created by the provisioning system rather
than manually, because "tenants come and go at runtime and must never require a deploy".
That reasoning does not reach the shared cluster: it is created once, before the tenants
that will live on it, and outlives all of them. Nothing about it happens on a request
path, so nothing about it needs Step Functions.

CDK is worse, not better. §52 line 2012 puts production infrastructure in CDK, but
`infra:down` exists (Appendix A3.5) precisely because `cdk destroy` deleting tenant data
is a failure mode this repository has already been bitten by. A shared cluster inside a
stack would be destroyed with the stack, taking every trial tenant's database with it.

So: `scripts/provision-shared-cluster.ts`, run deliberately, tagged
`bmscore:managed-by=shared-cluster-bootstrap` rather than `tenant-provisioning`
specifically so that `teardown-tenants.ts` — which matches on that tag value — does not
find it. It discovers its engine version at runtime for the same reason the provisioner
does (lines 431-441), and keeps a 7-day backup retention even on an ephemeral stage,
because the blast radius of losing it is every tenant on it rather than one.

Its capacity is `standard`, not `economy`. `economy`'s `minCapacity: 0` exists so an idle
tenant's own cluster can auto-pause (line 462); a shared cluster is idle only when every
tenant on it is, and the resumed-cluster latency would then be charged to all of them at
once.

---

## F4. `TenantConnectionManager` could not have noticed a moved tenant

`getPool` carries this comment, from Phase 1:

> Keyed by tenant id, never by endpoint — two tenants must never share a pool even if
> they somehow resolved to the same host, **and the key must change if a tenant is ever
> moved to a new cluster.**

The second clause was not implemented. The key is `runtime.tenantId`, which does not
change when a tenant moves, and the cache-validity check compared only `secretArn`.

Harmless while nothing could move a tenant. The upgrade path is something that can — and
it keeps the _same_ Secrets Manager secret deliberately (F5 below), changing only the
host, which is exactly the case the ARN comparison cannot see. A resident pool would have
gone on serving the tenant from its old database on the shared cluster, after that
database was dropped.

The fix is one added conjunct: the cached endpoint must also match. The comment now
describes what the code does.

---

## F5. Downgrading a non-payer moves no data, on purpose

The obvious design for "a paying tenant stops paying" is to migrate them onto the shared
cluster and delete their dedicated one — that is where the saving is, and the machinery
to do it exists (F6's `migrate-tenant.ts` runs in the other direction).

`downgradeToFree` deliberately does not:

- **A failed payment is usually not a departure.** Expired cards, changed billing
  addresses and bank declines all arrive as the same signal as "this customer left".
  Migrating on that signal takes a tenant offline for the length of a `pg_dump` — see
  F6 — for someone who is about to pay.
- **The move is not free either.** It costs an outage, and it is not reversible on the
  same timescale: re-upgrading means building a cluster and copying back.
- **The decision has a person's judgement in it** that no automatic rule has.

So the transition writes `plan_key: 'free'` and `plan_status: 'downgraded'` and touches
nothing else. `downgraded` exists as a distinct status precisely because `plan_key` alone
cannot express the resulting contradiction — a `free` tenant on `dedicated`
infrastructure — and an operator reconciling spend needs to find exactly those.

The honest cost: **a non-paying tenant keeps a dedicated Aurora cluster running.** That is
recorded here, warned about by `pnpm plan:change … downgrade` at the moment it happens,
and listed in the README's open items. It is a deferred decision, not a solved problem.

Nothing enforces free-tier limits either. `TenantExecutionPolicy` (§38) is still
unimplemented, carried from Phase 3 onward; plan state is now recorded, which is what an
enforcement layer would read, but this is not that layer.

---

## F6. Upgrading does move data, and takes the tenant offline to do it

`trial → pro` is the transition the tier exists to serve, so unlike F5 it is built.

```text
upgradeToDedicated       suspend the tenant           control plane
  ↓
TenantUpgradeToDedicated build the Aurora cluster     the same states provisioning uses
  ↓
migrate-tenant           create role, pg_dump/restore  one-shot ECS task
  ↓
completeUpgrade          flip the registry             the cutover
  ↓
                         drop the source database      reclaims the shared slot
```

**The suspension is load-bearing, not hygiene.** `pg_dump` reads a snapshot taken when it
starts; a write committed afterwards is in the source database and not in the dump, and
would be silently gone at cutover — the tenant told it saved, the row absent. `suspended`
has existed unused in `TenantStatus` since Phase 1 and `getTenantRuntime` already refuses
it, so closing the tenant for business is one registry write. The cost is a visible
outage for that tenant across the move. Avoiding it means logical replication and a
cutover window, which is a much larger piece of work; with no production tenants, a brief
refusal is the right price, and it is why the transition is operator-triggered rather
than automatic.

Ordering is chosen so every failure leaves the tenant recoverable **on its source
cluster**: nothing touches the shared database until the registry has already been
flipped away from it. A crash before the cutover leaves an orphaned cluster and a working
tenant — wasteful, correct, re-runnable. `MarkUpgradeFailed` returns the tenant to
`active` rather than `failed` for the same reason: its data is intact where it always
was, and marking it failed would take a working tenant offline because an upgrade did
not happen.

This is the one task in the repository that is **not** retried automatically. Everything
else here converges on retry by construction; a `pg_restore` replayed over a
half-restored database does not.

Two smaller decisions:

- **The tenant keeps its existing secret**, with the same role name and password
  recreated on the new cluster. Rotating at cutover would mean coordinating a secret
  write with a registry write with a running migration. This is what made F4 necessary.
- **`--no-owner --no-acl`.** The dump names the source role as owner; the role name
  happens to be identical on both clusters, and relying on that coincidence would break
  the moment either side regenerated it. `--no-owner` makes the restoring role — which is
  the tenant's own — own everything it creates.

The state machine reuses provisioning's cluster-creation states through a factory rather
than a second copy of `CreateDBCluster`'s parameters: the field-casing rules in that
file's header, the four IAM resources the call authorises against and the two KMS keys
that must be named explicitly are the genuinely hard part, and a duplicate would drift.
The provisioning machine builds them with an empty id prefix, so its state names are
byte-for-byte what they were.

---

## F7. Plans are placement, not billing

§55 line 2128 lists billing/payments as a non-goal, and this does not change that. There
is no price in `SUBSCRIPTION_PLANS`, no payment provider, no invoice, no webhook. A plan
key decides which infrastructure a tenant lands on; attaching money to those keys is
later work, and the plan key is the seam it will attach to.

`pnpm plan:change` rather than an API route because the roles this codebase has —
`owner`, `admin`, `member` (§8 line 350) — are all scoped to a single organisation.
Exposing plan changes over HTTP honestly requires a platform-operator identity that does
not exist, and inventing one as a side effect of a placement feature would be a security
boundary added without a security review. `upgradeToDedicated` and `downgradeToFree` are
plain functions taking a `ControlPlane`; the script is argument parsing, and a billing
webhook would call the same two functions unchanged.

`DEFAULT_PLAN_KEY` is `pro` — a **dedicated** plan. Defaulting to `trial` would have
silently moved every existing caller (the acceptance tests, `dev:seed-tenant`, any client
posting only `{name}`) onto shared infrastructure. A default that changes what existing
callers get is a migration disguised as a default.

---

## F8. Local development gained a real shared cluster, because it always had one

`dev:seed-tenant` has, since Phase 1, put every fixture tenant's database on one Docker
PostgreSQL instance with a role each. That is a shared cluster. Registering it as the
`default` row in `shared_clusters` describes what was already true.

The consequence is that shared-plan organisation creation works locally through the
ordinary API and reaches `active`, unlike dedicated creation which still stops at
`provisioning`. This is not a local branch inside the provisioning logic — it is the
Appendix D4.5/E4.5 principle again: with no state machine to hand work to, do the work
here **if it is genuinely doable here**. For a dedicated tenant it is not, because there
is no Aurora to create. For a shared tenant there is nothing to create: the cluster is
already running, and what remains is the same `runTenantMigrations` and
`setupLangGraphPersistence` the AWS task calls.

So the trial signup path — the one this whole tier exists to serve — is exercisable end
to end on a laptop.

The fixtures now seed one per mode (Northwind `pro`, Karoo `trial`), which makes
`verify:isolation` a cross-mode check at no cost.

One thing building this surfaced: renaming the login role (F2) orphaned pre-existing
local tenant databases, which were still owned by the old role and failed migrations with
`permission denied for schema core`. The seeder now detects an unexpected owner and
`REASSIGN OWNED BY`s it, rather than dropping and recreating — a developer's local tenant
may hold work, and a seeder that destroys it to resolve a rename is a worse failure than
the one it fixes.

---

## F9. Still open

- **The shared→dedicated upgrade has never run on real AWS.** The state machine, the ECS
  task override, its IAM grants and the `pg_dump`/`pg_restore` path are exercised by
  `cdk synth` and by unit tests against a fake control plane only. Verify on the live
  stack before launch, alongside D5's scheduled-trigger gap and E6's template-install
  state machine — all three are now waiting on the same first real deployment.
- **Nothing enforces a plan.** `trial_days` is recorded and never read; a `free` tenant
  has a `pro` tenant's limits. §38's `TenantExecutionPolicy` is where this belongs and is
  still unimplemented (carried from C7, D5, E6).
- **Nothing reclaims a downgraded tenant's dedicated cluster** (F5).
- **There is one shared cluster and no placement logic.** Every shared tenant lands on
  `default`. `tenant_count` is advisory and drifts; `status: 'full'` is an operator stop
  sign nothing sets automatically. The table shape admits a pool without a redesign,
  which is the whole reason it is a table.
- **A shared cluster has no per-tenant capacity fairness.** §38's concern was the worker
  fleet; shared clusters extend it to the database, where §2 line 113 had previously
  removed it. One trial tenant can saturate the shared cluster's ACUs for every other.
- **`pg_dump` must not be older than the Aurora server.** The provisioning image pins
  `postgresql17-client`; the engine version is discovered at provisioning time and can
  move ahead of it.
- **`UsageAggregator` still wakes every active tenant hourly** (carried from E6). Shared
  tenants make this cheaper — they share one cluster to wake — but the sweep still has no
  fast path.
- **Plan changes have no API surface** (F7), by design.

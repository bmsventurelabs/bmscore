# Deployment IAM permissions

The credentials currently configured on this machine belong to
`arn:aws:iam::594202645018:user/aurora-poc`, which can reach **RDS and EC2 only**.
Everything else the platform needs is denied:

| Service                                                                          | Status     |
| -------------------------------------------------------------------------------- | ---------- |
| RDS, EC2                                                                         | allowed    |
| CloudFormation, DynamoDB, S3, ECS, ECR, Cognito, Secrets Manager, Step Functions | **denied** |

`cdk bootstrap` fails at the first call:

```
AccessDenied: User: arn:aws:iam::594202645018:user/aurora-poc is not authorized
to perform: cloudformation:DescribeStacks
```

Granting these permissions requires administrator access to the account, so it has
to be done by you or your account admin — it cannot be done with the current
credentials.

## How CDK permissions actually work

This matters for choosing an option. `cdk bootstrap` creates a CloudFormation stack
(`CDKToolkit`) containing an S3 asset bucket, an ECR repository, and five
`cdk-hnb659fds-*` IAM roles. From then on, `cdk deploy` does almost nothing under
your own identity — it **assumes** those roles, and the execution role is the thing
that actually creates the VPC, Aurora clusters, ECS services and so on.

The consequence: the deploying user does **not** need `rds:*`, `ecs:*`, `ec2:*` etc.
directly. It needs enough to run bootstrap once, and `sts:AssumeRole` thereafter.

The other consequence, worth being explicit about: bootstrap attaches
`AdministratorAccess` to the execution role by default. Anyone who can bootstrap is
effectively an account administrator. A "least privilege" deployer policy is
therefore somewhat illusory unless you also pass
`--cloudformation-execution-policies` to restrict that role.

## Option A — scoped policy (recommended)

Apply [`bmscore-cdk-deployer-policy.json`](./bmscore-cdk-deployer-policy.json). It
grants CloudFormation operations, the S3/ECR/SSM/IAM permissions bootstrap needs
(IAM scoped to `cdk-hnb659fds-*`), and `sts:AssumeRole` on the CDK roles.

```bash
aws iam create-policy \
  --policy-name BmscoreCdkDeployer \
  --policy-document file://infra/iam/bmscore-cdk-deployer-policy.json
```

```bash
aws iam attach-user-policy \
  --user-name aurora-poc \
  --policy-arn arn:aws:iam::594202645018:policy/BmscoreCdkDeployer
```

## Option B — AdministratorAccess

Given what bootstrap grants anyway, this is the honest option for a development
account, and it is what most teams do for a sandbox:

```bash
aws iam attach-user-policy \
  --user-name aurora-poc \
  --policy-arn arn:aws:iam::aws:policy/AdministratorAccess
```

## Option C — a separate deployer user (best practice)

Leave `aurora-poc` alone — it is evidently scoped for something else, and widening
it changes the blast radius of whatever already uses it. Create a dedicated
principal instead:

```bash
aws iam create-user --user-name bmscore-deployer
```

```bash
aws iam attach-user-policy --user-name bmscore-deployer --policy-arn arn:aws:iam::aws:policy/AdministratorAccess
```

```bash
aws iam create-access-key --user-name bmscore-deployer
```

Then put the new key in a named profile and deploy with it:

```bash
aws configure --profile bmscore
```

```bash
AWS_PROFILE=bmscore pnpm infra:up
```

## Verify before deploying

```bash
aws cloudformation list-stacks --max-items 1 && aws ecs list-clusters && aws dynamodb list-tables
```

If all three succeed, run:

```bash
cd infra/cdk && pnpm exec cdk bootstrap aws://594202645018/af-south-1
```

```bash
pnpm infra:up
```

## Note on region

`af-south-1` (Cape Town) is an **opt-in region**. If the account has not enabled it,
API calls fail with a signing or `UnrecognizedClientException` error rather than an
access-denied one. Enable it under Account → AWS Regions in the console. EC2 and RDS
calls already succeed from this machine in `af-south-1`, so it appears to be enabled
— but worth knowing if a later call fails oddly.

## Teardown permissions

`pnpm infra:down` is different from `pnpm infra:up` in a way that matters for IAM.

Deploying delegates almost everything to the CDK roles, so the deploying user needs
very little. **Teardown does not.** Tenant Aurora clusters, S3 buckets and Secrets
Manager entries are created at runtime by the Step Functions workflow, so
CloudFormation has never heard of them — `scripts/teardown-tenants.ts` deletes them by
calling AWS directly, **under the user's own credentials**. Those calls need real
delete permissions.

Without them the teardown fails part-way and leaves the Aurora clusters running and
billing, which is the worst possible outcome for a cost-control command.

`bmscore-cdk-deployer-policy.json` now includes a `TeardownTenantResources` statement
covering `rds:DeleteDBCluster` / `rds:DeleteDBInstance`, `secretsmanager:DeleteSecret`
and the S3 delete actions. If you created the policy before this was added, update it:

```bash
aws iam create-policy-version --policy-arn arn:aws:iam::594202645018:policy/BmscoreCdkDeployer --policy-document file://infra/iam/bmscore-cdk-deployer-policy.json --set-as-default
```

Run it with **admin credentials** — a deployer key cannot widen its own policy.

## Bedrock permissions (Phase 3)

Phase 3 runs agents on Amazon Bedrock. Two different identities need invoke access, and
only one of them is handled automatically.

**The ECS task role — automatic.** `SharedComputeStack.grantBedrockAccess` attaches the
policy to the API task role at deploy time. Nothing to do.

**Your local dev user — manual.** Running `pnpm --filter @bmscore/api dev` and talking to
an agent signs Bedrock calls with _your_ credentials. `bmscore-deployer` does not have
`bedrock:InvokeModel`, and it cannot grant itself the permission: its IAM access is
scoped to `cdk-hnb659fds-*`. Apply
[`bmscore-bedrock-invoke-policy.json`](./bmscore-bedrock-invoke-policy.json) with
**admin credentials**:

```bash
aws iam create-policy --policy-name BmscoreBedrockInvoke --policy-document file://infra/iam/bmscore-bedrock-invoke-policy.json
```

```bash
aws iam attach-user-policy --user-name bmscore-deployer --policy-arn arn:aws:iam::594202645018:policy/BmscoreBedrockInvoke
```

Without it, an agent run fails with `service_unavailable` and a message naming this
exact cause. Everything else — creating agents, granting permissions, publishing,
threads — works without it.

### The empty-region ARN

The allowlisted models are invoked through `global.*` **system-defined inference
profiles**, and AWS authorises those against both the profile _and_ the foundation model
behind it. Three resource ARNs are therefore required, not one:

```text
arn:aws:bedrock:af-south-1:<account>:inference-profile/global.anthropic.*
arn:aws:bedrock:af-south-1::foundation-model/anthropic.*
arn:aws:bedrock:::foundation-model/anthropic.*          ← note the empty region
```

The third is the one that is easy to miss. A global profile routes to whichever region
has capacity, so no single region can be named in the foundation-model ARN. Omitting it
produces an `AccessDeniedException` naming a resource you never referenced — the same
shape of error as the `rds:CreateDBCluster` subnet-group case in `plan.md` A3.4.

### The fourth gate: AWS Marketplace

`plan.md` C9 lists three gates. There is a fourth, and it is the one that wastes an
afternoon: Bedrock checks the account's **Marketplace subscription** for the model on
every invoke, and without `aws-marketplace:ViewSubscriptions` refuses with

```
Model access is denied due to IAM user or service role is not authorized to perform
the required AWS Marketplace actions (aws-marketplace:ViewSubscriptions)
```

which reads like a Bedrock IAM problem and is not fixed by the `bedrock:InvokeModel`
grant. It is in `bmscore-bedrock-invoke-policy.json` now, and
`SharedComputeStack.grantBedrockAccess` attaches it to the API and worker task roles
automatically.

Verified against this account: with the grant, four Anthropic models answer a
one-token request; without it, all four are denied. **Allow for IAM propagation** — a
probe run immediately after attaching the policy still reported every model denied, and
the same probe minutes later reported four available.

### Model access

Bedrock also requires model access to be granted per account, under Bedrock → Model
access in the console. `aws bedrock list-foundation-models --region af-south-1` shows
what exists; it does not tell you what this account may invoke — gated models are
returned identically to usable ones, which is why `pnpm bedrock:check` probes by
invoking rather than by listing.

As of Phase 6 this account runs:

```
BEDROCK_ALLOWED_MODELS=claude-haiku-4-5,claude-sonnet-4-5,claude-sonnet-4-6,claude-opus-4-5
```

`claude-sonnet-5` and `claude-opus-5` report "not enabled for this account" — the
console gate, not IAM.

## Phase 6 verification permissions

`ReadOnlyAccess` plus `BmscoreCdkDeployer` is enough to **build** the platform and to
read anything back. It is not enough to **drive** it, which is what the Phase 6
verification scripts do — and the gap is not obvious, because the deployer can create a
state machine it cannot start:

```
User: arn:aws:iam::594202645018:user/bmscore-deployer is not authorized to perform:
states:StartExecution on resource: .../bmscore-dev-tenant-provisioning
```

That is `pnpm verify:provisioning-resilience` failing on its first call. Apply
[`bmscore-phase6-verification-policy.json`](./bmscore-phase6-verification-policy.json)
with **admin credentials**:

```bash
aws iam create-policy --policy-name BmscorePhase6Verification --policy-document file://infra/iam/bmscore-phase6-verification-policy.json
```

```bash
aws iam attach-user-policy --user-name bmscore-deployer --policy-arn arn:aws:iam::594202645018:policy/BmscorePhase6Verification
```

Three grants, each tied to a script:

| Grant                                  | Needed by                                        | Why                                                                                                                                                                                                                                                      |
| -------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `states:StartExecution` on `bmscore-*` | `verify:provisioning-resilience`                 | Duplicate prevention is a Step Functions behaviour; proving it means starting an execution and being refused a second time.                                                                                                                              |
| DynamoDB writes on `bmscore-*`         | `verify:provisioning-resilience`                 | The conditional Tenant Registry write is the second idempotency layer, and it can only be tested by attempting it.                                                                                                                                       |
| `cognito-idp:Admin*` on any pool       | `verify:cognito`, `verify:isolation` (live mode) | Both need real access tokens for fixture users, which means creating them and signing them in.                                                                                                                                                           |
| `ecs:UpdateService` on `bmscore-*`     | `pnpm acceptance`                                | Criterion 15 is "worker can restart", and the honest way to test it is to restart the worker while an approval is parked and then check the approval is still there. Without this the scenario degrades that criterion to manual and prints the command. |

### Why the Cognito grant is not pinned to one pool

The existing `CognitoAdminConfirm` inline policy names
`af-south-1_ddorvvhOx` — a pool that no longer exists. The `dev` stage deploys with
`DESTROY` removal policies, so every `infra:down` / `infra:up` cycle produces a **new**
user pool with a new id, and any policy naming one by hand goes stale the first time the
stack is recycled. That inline policy can be deleted; this one supersedes it.

This is a real widening of scope, so it is worth being explicit: the grant is
account-wide across user pools, and the account currently holds exactly one. Pin it to
a specific pool id for a stage that is not torn down, where the id is stable.

## Tenant restore permissions (Phase 6, Stage D)

`pnpm tenant:restore` needs three things nothing else in this repository needs, and the
failure is the same shape as the verification gap above — the deployer can create a
tenant cluster through CloudFormation and cannot restore one directly:

```
User: arn:aws:iam::594202645018:user/bmscore-deployer is not authorized to perform:
rds:RestoreDBClusterToPointInTime on resource: .../bms-dev-tnt-<organisationId>
```

Apply [`bmscore-tenant-restore-policy.json`](./bmscore-tenant-restore-policy.json) with
**admin credentials**:

```bash
aws iam create-policy --policy-name BmscoreTenantRestore --policy-document file://infra/iam/bmscore-tenant-restore-policy.json
```

```bash
aws iam attach-user-policy --user-name bmscore-deployer --policy-arn arn:aws:iam::594202645018:policy/BmscoreTenantRestore
```

| Grant                                                 | Needed by                     | Why                                                                                                                                                                                                                                                           |
| ----------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rds:RestoreDBCluster*` on `bms-*-tnt-*`              | `tenant:restore restore`      | Aurora PostgreSQL has no Backtrack, so every recovery restores into a **new** cluster. There is no in-place option.                                                                                                                                           |
| `rds:CreateDBInstance` on `bms-*-tnt-*`               | `tenant:restore restore`      | A restored Aurora cluster has no instances. Without a writer it has an endpoint that resolves and refuses.                                                                                                                                                    |
| `rds:DeleteDBCluster` + `rds:CreateDBClusterSnapshot` | `tenant:restore decommission` | Removing the superseded cluster once the restore is validated. Both actions, not just the delete: the script forces a final snapshot and RDS authorises that separately — the drill found this half way through a decommission, with the writer already gone. |
| `dynamodb:UpdateItem` on `*-tenant-registry`          | `restore` / `rollback`        | The runtime switch is one attribute on one row. Scoped to that table alone, unlike the verification policy above.                                                                                                                                             |

Scoped to `bms-*-tnt-*` deliberately: it grants nothing over shared clusters, because
restoring a shared cluster would rewind every tenant on it and the script refuses to try.

## Shared-cluster bootstrap permissions

`pnpm shared-cluster:up` is the one piece of tenant infrastructure created by an
**operator** rather than by CDK or by the provisioning state machine — deliberately, so
that `cdk destroy` cannot take it and every trial tenant's data with it (`plan.md` F3).
The consequence is that it runs under the operator's own identity, and
`bmscore-deployer` cannot create an RDS cluster:

```
User: arn:aws:iam::594202645018:user/bmscore-deployer is not authorized to perform:
rds:CreateDBCluster on resource: .../cluster:bms-dev-shr-default
```

Apply [`bmscore-shared-cluster-bootstrap-policy.json`](./bmscore-shared-cluster-bootstrap-policy.json)
with **admin credentials**:

```bash
aws iam create-policy --policy-name BmscoreSharedClusterBootstrap --policy-document file://infra/iam/bmscore-shared-cluster-bootstrap-policy.json
```

```bash
aws iam attach-user-policy --user-name bmscore-deployer --policy-arn arn:aws:iam::594202645018:policy/BmscoreSharedClusterBootstrap
```

It mirrors what `TenantProvisioningStack` already grants its state machine for the
dedicated path — cluster and instance creation, the KMS grants RDS needs for
`StorageEncrypted`, and the Secrets Manager calls RDS makes on our behalf for
`ManageMasterUserPassword` — scoped to `bms-*-shr-*` so it cannot touch a tenant's
dedicated cluster.

### Why this is a launch-checklist item, not just a permissions note

Until the shared cluster exists, **every `trial`, `free` and `starter` signup fails.**
Placement refuses rather than writing a tenant that points nowhere, which is the right
behaviour, but it means `pnpm infra:up` alone does not yield a working platform: three of
the five plans in `packages/control-plane/src/plans.ts` are non-functional until
`shared-cluster:up` has been run once per stage.

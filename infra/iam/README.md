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

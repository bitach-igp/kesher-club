# Prod release pipeline: owner setup (T-0081, T-0085)

Production's human gate is an AWS CodePipeline in the prod account (T-0096), not GitHub. This page covers its base,
`infra/terraform/envs/prod-pipeline` with `modules/prod-pipeline-base`: the artifact store and its key, the two deploy parameters, the
GitHub read token and the named approvers. The pipeline's roles (T-0084), the guard on other principals (T-0085) and the pipeline itself
(T-0096) are added to the same root by their cards and documented here when they land.

CodePipeline has no resource policy, so everything around it that can carry one does:

| Resource | Who may | Everyone else |
|---|---|---|
| Artifact bucket `zuz-prod-pipeline-artifacts-<account id>` | the pipeline service role and the two build roles (`zuz-prod-pipeline`, `-verify`, `-deploy`) may write and delete objects | denied `s3:PutObject`, `s3:DeleteObject*`, `s3:PutBucketPolicy`, `s3:DeleteBucketPolicy`, `s3:PutBucketVersioning`, `s3:PutLifecycleConfiguration`; non-TLS requests denied to all |
| Its KMS key `alias/zuz-prod-pipeline-artifacts` (rotating) | the same three roles may `kms:Decrypt` and `kms:GenerateDataKey`; the account root administers it with actions listed one by one (no wildcard, no `kms:CreateGrant`, nothing cryptographic) | no statement grants anyone else cryptographic use; see "What this does not stop" |
| Secret `zuz/prod/pipeline/github-read-token` | the verify build role may read it; `secret_admin_principal_arns` may put it | denied `GetSecretValue`; denied `PutSecretValue` and `UpdateSecret` (which can set a value too) |
| Parameters `/zuz/prod/pipeline/terraform-vars` (String), `/zuz/prod/pipeline/pager-endpoint` (SecureString) | the deploy build role reads them (T-0084) | the owner puts the values; Terraform writes only a placeholder and ignores the value afterwards |
| Approve action `<pipeline>/Approve/Approve` | the approver group or permission set (`approvers` output) | nobody else holds `codepipeline:PutApprovalResult` (T-0084, T-0085) |

The roles are matched by `aws:PrincipalArn` on ARNs composed from their names, so this root applies before T-0084 creates them. The
composed ARNs are `arn:<partition>:iam::<account>:role/<name>`, with no path: T-0084 must create the roles with the default path `/`, or
the bucket, key and secret would admit none of them.

### What this does not stop

These policies are not a wall against an account administrator; they narrow who can act, and T-0085's guard and T-0083's audit cover
the rest:

- **Key policy.** `kms:PutKeyPolicy` stays with the account root, because a key must stay recoverable. So an administrator with IAM
  rights to it can rewrite the key policy and then grant itself `Decrypt`. T-0085's guard denies `kms:PutKeyPolicy`,
  `ScheduleKeyDeletion` and `DisableKey` on this key to the principals it is attached to; T-0083's audit lists who could still do it.
- **Secret resource policy.** `secretsmanager:PutResourcePolicy` and `DeleteResourcePolicy` are not denied here (denying them to all but
  a list would let a wrong list lock the policy for good); an administrator could loosen the policy and then read or set the token.
  T-0085's guard denies them, with `PutSecretValue` and `DeleteSecret`, to the principals it is attached to.
- **Bucket.** S3 always lets the account's root user put or delete a bucket policy, whatever the policy says.

## Apply

This root is applied by the owner by hand, with administrator credentials in the prod account; never by the pipeline (its roles cannot
write `envs/prod-pipeline.tfstate`, so a deploy cannot change its own gate).

```sh
cd infra/terraform/envs/prod-pipeline
terraform init -backend-config=backend.hcl
terraform apply \
  -var prod_account_id=<prod account id> -var region=<prod region> \
  -var 'secret_admin_principal_arns=["<your administrator role ARN or pattern>"]' \
  -var approver_iam_group_name=zuz-prod-approvers      # or: -var approver_permission_set_name=<permission set>
```

Set exactly one of `approver_iam_group_name` and `approver_permission_set_name`; the plan fails otherwise. For an Identity Center
administrator, `secret_admin_principal_arns` takes the role's ARN with its path, for example
`arn:aws:iam::<account id>:role/aws-reserved/sso.amazonaws.com/*/AWSReservedSSO_AdministratorAccess_*` (a pattern is allowed).

Changing the bucket later: `s3:PutBucketPolicy`, `DeleteBucketPolicy`, `PutBucketVersioning` and `PutLifecycleConfiguration` are denied
to every principal but the pipeline roles, administrators included, so an apply that changes any of them fails with AccessDenied. To
change one, sign in as the account's root user (S3 always lets it put or delete a bucket policy), delete the bucket policy
(`aws s3api delete-bucket-policy --bucket <bucket>`), then apply as the administrator: the apply puts the policy back last.
The same applies to `terraform destroy` and to anything that replaces the bucket policy. If the AWS Organization has removed
member-account root credentials, the root step is done with `sts:AssumeRoot` and the `S3UnlockBucketPolicy` task policy.
Whoever applies must also be in `secret_admin_principal_arns`: any change to the secret (description, key) is an `UpdateSecret`,
which the secret's policy denies to everyone else.

## Owner actions

1. **Approvers.** Before the first apply, create the approver IAM group (e.g. `zuz-prod-approvers`) or the Identity Center permission set
   whose name you pass. Add the approvers: people, never roles or machine users. Prefer at least one approver who does not also hold
   administrator rights in this account: an administrator can bypass any gate, so an approver without them is the one whose approval
   means something on its own.
   - IAM group: the apply attaches the approver policy (`zuz-prod-pipeline-approve`) to it.
   - Permission set: nothing is attached by Terraform. Copy `terraform output -raw approver_policy_json` into the permission set's inline
     policy and assign it to the approvers for this account. Re-paste it whenever the output changes.
2. **GitHub read token.** Create a fine-grained personal access token (or one owned by a dedicated machine account) for this repository
   only, with read-only access to **Contents**, **Pull requests** and **Commit statuses**, and nothing else. Put it in the secret, as one
   of the `secret_admin_principal_arns`:
   ```sh
   aws secretsmanager put-secret-value --secret-id zuz/prod/pipeline/github-read-token --secret-string '<token>'
   ```
   Note the token's expiry and rotate it the same way before it lapses; the verify build fails without it.
3. **Parameters.** Put prod's real values in the two parameters (they move here from the GitHub environment `prod`):
   ```sh
   aws ssm put-parameter --overwrite --name /zuz/prod/pipeline/terraform-vars --type String --value '<prod TERRAFORM_VARS>'
   aws ssm put-parameter --overwrite --name /zuz/prod/pipeline/pager-endpoint --type SecureString --value 'https://<pager integration URL>'
   ```
   Terraform never reads them back or overwrites them (`ignore_changes = [value]`), so the values stay out of its state.

## The GitHub side: the handoff (T-0079)

`release.yml` deploys and smokes every release on staging (`deploy-staging`, `docs/setup/deploy.md`, "The release chain"), then its `handoff`
job proposes that commit to this pipeline. It has no environment and holds only `contents: read` and `id-token: write`: it assumes the
handoff role, chains to the pipeline's starter role, starts one execution at the release commit and reads its status. The pipeline does the
rest (verify, soak, approval, deploy). Three repository variables turn it on; with any unset the job ends green with a `::warning::` and
says no prod release was proposed:

| Variable | Value |
|---|---|
| `AWS_PROD_HANDOFF_ROLE_ARN` | `envs/shared` output `prod_handoff_role_arn` (T-0078) |
| `AWS_PROD_PIPELINE_STARTER_ROLE_ARN` | this root's output `starter_role_arn` (T-0084) |
| `PROD_PIPELINE_NAME` | the pipeline's name (the module default `zuz-prod-release` until T-1303 adds the root's `pipeline_name` output) |

`AWS_REGION` (already a repository variable) names the region the starter and the pipeline are called in.

**Retirement of the GitHub environment `prod`.** No workflow declares it any more (`deploy.yml` is staging only, `deploy-web.yml` lost its
`prod` option). After the first `release.yml` run on `main` that includes this change is green, delete the environment `prod` in GitHub
(Settings, Environments), with its variable `TERRAFORM_VARS` and secret `PAGER_ENDPOINT` (they live in the SSM parameters above), and delete
the repository variables `AWS_CI_ROLE_PROD_ARN` and `AWS_PROD_ACCOUNT_ID`. Until prod's deploy body lands (T-1302) the pipeline's deploy build
refuses after the gate, so prod has no deploy path at all; the prod site publish (`deploy-web.yml`) is paused until it moves into the pipeline.

## The guard on other principals (T-0085)

The prod account also holds unrelated legacy workloads, and CodePipeline has no resource policy. A legacy role, user or group with
broad `codepipeline:*`, `codebuild:*`, `iam:PassRole` or administrator rights could approve a release, edit the pipeline, start a build
as the deploy role or change what the pipeline reads. `modules/prod-pipeline-base` therefore creates `zuz-prod-pipeline-guard`, a managed
policy of `Deny` statements only (an explicit deny wins over any allow), and attaches it to every name in `guarded_role_names`,
`guarded_user_names` and `guarded_group_names` (inputs of `envs/prod-pipeline`, default empty: the guard exists but is attached nowhere).

| Statement | Denies | On |
|---|---|---|
| `PipelineControl` | `PutApprovalResult`, `UpdatePipeline`, `DeletePipeline`, `Start`/`StopPipelineExecution`, `RetryStageExecution`, `OverrideStageCondition`, `Disable`/`EnableStageTransition`, `RollbackStage`, `PutActionRevision` | the pipeline, its stages and actions |
| `BuildProjects` | `UpdateProject`, `DeleteProject`, `StartBuild`, `StartBuildBatch`, `RetryBuild`, `RetryBuildBatch`, `StopBuild`, `StopBuildBatch`, `CreateWebhook`, `UpdateWebhook`, `PutResourcePolicy` | the two projects |
| `PipelineRoles` | `PassRole` and every role write (trust, inline and attached policies, boundary, tags, delete) | `role/zuz-prod-pipeline*` and the four roles by name |
| `GuardAndApproverPolicyDetach` | `Detach{Role,User,Group}Policy` where `iam:PolicyARN` is the guard or the approver policy | any principal (IAM authorizes a detach on the principal, so the policy is matched by condition) |
| `GuardAndApproverPolicyVersions` | `CreatePolicyVersion`, `DeletePolicy`, `SetDefaultPolicyVersion` | the guard and the approver policy |
| `ApproverGroupMembership` | `AddUserToGroup`, `RemoveUserFromGroup` | the approver group (IAM group approvers only) |
| `PipelineParameters`, `DeployedRecord` | `PutParameter`, `DeleteParameter`, `DeleteParameters`, `LabelParameterVersion` | the two pipeline parameters; `/zuz/prod/deployed-*` |
| `ArtifactBucket` | bucket policy, object writes and deletes, versioning, lifecycle | the artifact bucket |
| `ArtifactKey`, `ArtifactKeyAlias` | `PutKeyPolicy`, `ScheduleKeyDeletion`, `DisableKey`; `DeleteAlias`, `UpdateAlias` | the artifact key; its alias |
| `GitHubTokenSecret` | `PutSecretValue`, `UpdateSecret`, `Put`/`DeleteResourcePolicy`, `DeleteSecret` | the GitHub read-token secret |
| `ExemptRoles` | `sts:AssumeRole`, `PassRole` and every role write (trust, inline and attached policies, boundary, update, delete, tags) | `zuz-deploy`, `OrganizationAccountAccessRole`, `zuz-break-glass` and the roles in `secret_admin_principal_arns` |
| `ApproverAndAdminUserCredentials` | `Create`/`UpdateAccessKey`, `Create`/`UpdateLoginProfile`, `Enable`/`Deactivate`/`ResyncMFADevice`, `PutUserPolicy`, `AttachUserPolicy`, `CreateServiceSpecificCredential`, `UploadSSHPublicKey` | each approver group member (read from the group at every plan) and the users in `secret_admin_principal_arns` |
| `SourceConnection` | `UpdateConnectionInstallation`, `DeleteConnection` (both the `codeconnections` and `codestar-connections` prefixes) | the connection |

Nothing here denies a read, and nothing names a resource outside the pipeline's own, so a legacy workload keeps everything else it does.
`envs/prod-pipeline` checks the guard against this list a second time (the `guard_policy_arn` output's preconditions) and fails the plan
if an action or resource is missing, a statement is anything but `Deny`, or the detach statement loses its condition.

**Never guarded.** The module refuses (the plan fails) to attach the guard to:

- the pipeline's own roles (`zuz-prod-pipeline*` and the four role names): the service role must pass the build roles and start builds;
- prod's deploy role `zuz-deploy`: it writes `/zuz/prod/deployed-*`, so it carries its own inline copy, below;
- the administration paths: `OrganizationAccountAccessRole`, `zuz-break-glass` (`admin_role_names`) and every role or user that
  `secret_admin_principal_arns` names (whoever applies this root): a guarded administrator could no longer detach the guard, and only
  the account's root user could undo it;
- the approvers: the approver group and, when users are guarded, each of its members (read with `iam:GetGroup` at plan time);
- Identity Center (`AWSReservedSSO_*`) and service-linked (`AWSServiceRoleFor*`) roles, which IAM does not let you attach to.

**The exempt principals cannot be taken over by a guarded one.** Being exempt would be a way around the guard: a guarded legacy
administrator could rewrite `zuz-break-glass`'s trust (dropping its MFA condition), assume it and detach the guard, or mint an access key
for an approver and approve a release. `ExemptRoles` and `ApproverAndAdminUserCredentials` deny that. Their legitimate users are not
affected, because none is a guarded principal: `zuz-deploy` is assumed from club-shared's `zuz-github-ci-prod`, `zuz-break-glass` from
club-shared's Identity Center roles (`break_glass_principal_arns`, MFA enforced by Identity Center), `OrganizationAccountAccessRole` from
the management account, and the Identity Center administrators sign in through SAML. The guard is attached only to principals of this
account. If you ever trust a principal of this account to assume `zuz-break-glass`, do not guard it: it would lose break-glass.
The approver list is read when the root is planned, so **re-apply after adding an approver**; each one adds about 50 characters, and the
plan fails if the guard passes the 6,144 characters of a managed policy (about eleven approvers more than one, with 574 characters of headroom at one approver after T-1300; past that, move the
approvers to a permission set).

**Attaching it.** Run T-0083's audit (`tools/release/pipeline/audit-iam.sh`), paste its `guarded_*` lines into the apply, and apply:

```sh
terraform apply ... -var 'guarded_role_names=["legacy-ci"]' -var 'guarded_user_names=["old-deployer"]' -var 'guarded_group_names=["Admins"]'
```

- A role can carry 10 managed policies by default; one that already has 10 fails the apply. Raise the quota, or merge two of its policies.
- A principal another tool manages (CloudFormation, another Terraform state) may have the attachment removed by that tool: attach the
  guard there instead (its ARN is the `guard_policy_arn` output). T-0083's audit reports a guard that went missing.
- An Identity Center permission set that the audit lists: add the guard's document (`terraform output -raw guard_policy_json`) to the
  permission set as an inline policy, unless it is the approvers' or your administrators' permission set.

**`zuz-deploy` in envs/prod.** The deploy build reaches prod's `zuz-deploy` (through `zuz-github-ci-prod`), which holds
`PowerUserAccess` and IAM on `zuz-*` roles. It carries the same statements inline (`zuz-prod-pipeline-guard`), without
`DeployedRecord`, so a reviewed `envs/prod` change cannot rewrite the gate it passed through. Since `envs/prod` cannot know the key and
secret ids, its copy matches the key by its alias (which `ArtifactKeyAlias` holds in place), the secret by its name, and any connection
in the account. It also denies `zuz-deploy` assuming `zuz-break-glass` or `OrganizationAccountAccessRole` (`AdministrationRoles`). It is applied by
the next prod deploy, like any `envs/prod` change.

**`zuz-deploy` can still escape, and only the approver stops it.** Its `ManageZuzRoles` statement lets it create, trust and attach
policies to any `zuz-*` role, `zuz-break-glass` and its own role included (this root manages both, so those writes cannot be denied to it
without breaking the deploy), and delete its own inline guard. A reviewed `envs/prod` change can therefore create an unguarded `zuz-*`
role that the pipeline's resources are open to, rewrite break-glass's trust, or drop the guard. Every such change is a diff under
`infra/`: Verify flags it in `SENSITIVE_PATHS`, and the approver's reading of that diff (and of the plan the deploy prints) is the only
control on this path.

**What the guard does not stop.** A guarded principal that keeps IAM write rights (`iam:CreateRole`, `CreateUser`, `AttachRolePolicy`
on others) can create a new, unguarded principal and act through it. Only an Organizations service control policy (the account layout,
Group A) or removing those rights closes that; T-0083's audit prints such principals as "can escape the guard". The account's root user
and the exempt administrators are not guarded at all: the guard narrows who can act, it is not a wall against an administrator.

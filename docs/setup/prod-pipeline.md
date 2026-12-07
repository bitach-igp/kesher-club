# Prod release pipeline: owner setup (T-0081)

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

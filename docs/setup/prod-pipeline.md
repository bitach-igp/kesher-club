# Prod release pipeline: owner setup (T-0081)

Production's human gate is an AWS CodePipeline in the prod account (T-0096), not GitHub. This page covers its base,
`infra/terraform/envs/prod-pipeline` with `modules/prod-pipeline-base`: the artifact store and its key, the two deploy parameters, the
GitHub read token and the named approvers. The pipeline's roles (T-0084), the guard on other principals (T-0085) and the pipeline itself
(T-0096) are added to the same root by their cards and documented here when they land.

CodePipeline has no resource policy, so everything around it that can carry one does:

| Resource | Who may | Everyone else |
|---|---|---|
| Artifact bucket `zuz-prod-pipeline-artifacts-<account id>` | the pipeline service role and the two build roles (`zuz-prod-pipeline`, `-verify`, `-deploy`) may write and delete objects | denied `s3:PutObject`, `s3:DeleteObject*`, `s3:PutBucketPolicy`; non-TLS requests denied to all |
| Its KMS key `alias/zuz-prod-pipeline-artifacts` (rotating) | the same three roles may `kms:Decrypt` and `kms:GenerateDataKey`; the account root administers it | no cryptographic use, administrators included |
| Secret `zuz/prod/pipeline/github-read-token` | the verify build role may read it; `secret_admin_principal_arns` may put it | denied `GetSecretValue` / `PutSecretValue` |
| Parameters `/zuz/prod/pipeline/terraform-vars` (String), `/zuz/prod/pipeline/pager-endpoint` (SecureString) | the deploy build role reads them (T-0084) | the owner puts the values; Terraform writes only a placeholder and ignores the value afterwards |
| Approve action `<pipeline>/Approve/Approve` | the approver group or permission set (`approvers` output) | nobody else holds `codepipeline:PutApprovalResult` (T-0084, T-0085) |

The roles are matched by `aws:PrincipalArn` on ARNs composed from their names, so this root applies before T-0084 creates them.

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

Changing the bucket policy later: `s3:PutBucketPolicy` is denied to every principal but the pipeline roles, administrators included. To
re-apply a changed bucket policy, delete the current one first (`aws s3api delete-bucket-policy --bucket <bucket>`), then apply.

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

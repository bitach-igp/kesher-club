# Prod's legacy fence: what `zuz-deploy` may not touch (T-1312)

Prod is not a fresh account. It already runs older systems (a Metabase, a MariaDB database, an Elasticsearch search, Lambda
functions, servers, the `bpay-terraform-state` bucket, email and SMS identities). The role that deploys ZuZ there, `zuz-deploy`,
holds AWS's `PowerUserAccess` on everything, so a reviewed change to `envs/prod`, or anything that reaches that role (the prod
pipeline's deploy build), could read or delete those older things. This page describes the guard against that. It is the first of
three: T-1313 (the last section of this page) covers servers, networks and the services with generated ids, T-1314 limits the other
`zuz-*` roles.

You do not run anything for the fence to work day to day. You apply it once (see "Putting it in place"), and you follow the name rule
below whenever a new ZuZ resource is added.

## The words used on this page

- **Role / `zuz-deploy`.** A set of permissions a program puts on for a while. `zuz-deploy` is the one Terraform uses in prod.
- **Inline policy.** A permission document stored inside one role. `zuz-deploy` has three: `zuz-iam-scope`, `zuz-prod-pipeline-guard`
  and the new `zuz-prod-legacy-fence`.
- **Deny.** A rule that says no. In AWS a Deny always beats any Allow, so `PowerUserAccess` cannot undo it.
- **Name rule.** The fence does not list the older things (that list would be wrong the day someone adds one). It says: in these
  services, `zuz-deploy` may only touch things whose name starts the way ZuZ names its own. Everything else is out of reach.
- **ARN.** The full address AWS gives a thing, for example `arn:aws:s3:::zuz-prod-web-<account id>` for a bucket.
- **CloudTrail.** AWS's log of who asked for what, including the requests that were refused.

## What it covers

One Deny per service, in `envs/prod/main.tf` (`local.legacy_fence_statements`, written to `aws_iam_role_policy.deploy_legacy_fence`,
named `zuz-prod-legacy-fence`). It refuses reads of data, writes, deletes, tagging and policy changes on any resource that does not
carry a ZuZ name:

| Service | ZuZ names that stay reachable | Notes |
| --- | --- | --- |
| S3 | buckets `zuz-*` and their objects | `zuz-prod-logs-<account id>`, `zuz-prod-web-<account id>` |
| RDS | `zuz-*` of any kind (instances, snapshots, groups), AWS's default parameter and option groups | the database is `zuz-prod`, its replica `zuz-prod-replica`, the last snapshot `zuz-prod-final` |
| OpenSearch / Elasticsearch (`es:`) | none | ZuZ uses none: every `es:` action is refused, whatever the name |
| Lambda | none | ZuZ uses none: every `lambda:` action is refused, whatever the name (a `zuz-*` function would be a way round until T-1314) |
| DynamoDB | none | ZuZ uses none: every `dynamodb:` action is refused, whatever the name |
| Secrets Manager | secrets `zuz/*` | `zuz/prod/<name>` |
| SSM Parameter Store | parameters `/zuz/*` | `/zuz/prod/deployed-*`, `/zuz/prod/deploy-in-progress` |
| CloudWatch Logs | log groups `/zuz/*` and `aws-waf-logs-zuz-*` | never `/aws/*`: a legacy Lambda's `/aws/lambda/<name>` and a legacy database's `/aws/rds/instance/<id>/...` are fenced |
| SES (manage actions) | the identity `var.domain`, configuration sets `zuz-*` | `ses:Send*` is not in this fence (T-1318) |
| SMS (End User Messaging, `sms-voice:`, manage actions) | configuration sets `zuz-*`, pools `zuz-*` | pools and phone numbers have generated ids, so in practice every pool change is an operator's; `sms-voice:SendTextMessage` is not in this fence (T-1318) |

The patterns are built from the partition, `var.account_id` and `var.domain` (never a literal account id, region or legacy name) and
accept any region of the ZuZ account, because the stack, the disaster-recovery copy, SES and SMS may each live in a different one.

### What is deliberately left out

- **List and describe calls, and every other call whose address is `*`** (for example `s3:ListAllMyBuckets`, `rds:DescribeDBInstances`,
  `logs:DescribeLogGroups`, `logs:PutResourcePolicy`, `ssm:DescribeParameters`, `secretsmanager:ListSecrets`). AWS gives these no
  name to judge, and Terraform's refresh needs them. They show that a legacy thing exists, never what is in it. For the three
  services ZuZ does not use (`es:`, `lambda:`, `dynamodb:`) they are refused anyway.
- **Actions that are denied although they carry no name.** The verbs the fence uses (`ses:Put*`, `sms-voice:Set*`, `rds:Create*` ...)
  also match a few account-level writes (`ses:PutAccountDetails`, `sms-voice:SetTextMessageSpendLimitOverride`,
  `s3:PutStorageLensConfiguration`, `rds:CreateDBProxy` ...). ZuZ does not use them, so they are refused too.
- **Servers, networks, load balancers, containers, encryption keys and anything else controlled by tags** (T-1313).
- **The permission boundary on other `zuz-*` roles** (T-1314), **account-wide controls** (T-1316), **legacy principals reaching ZuZ**
  (T-0083), **SES and SMS sending** (T-1318).
- **RDS's own master-password secret.** RDS creates it, named `rds!db-<id>`, when the database is created. That is not a ZuZ name,
  so the first `envs/prod` apply (an operator, with `OrganizationAccountAccessRole`) creates it, and so would any later replacement
  of the database. Other changes to the database do not need it.
- **Log groups an AWS service creates for ZuZ** (`/aws/rds/instance/zuz-*`, `/aws/ecs/containerinsights/zuz-*`, and CodeBuild's
  `/aws/codebuild/zuz-*`, which `envs/prod-pipeline` owns): not carved out. Nothing in `envs/prod` changes them.
- **Public parameters** such as `/aws/service/...`: `envs/prod` reads none.

## The name rule for a new ZuZ resource

Give it a name that starts like this, or the pipeline will be refused (an operator can still create it):

- S3 bucket, RDS instance or snapshot, SES configuration set, SMS configuration set: `zuz-` (DynamoDB, Lambda and OpenSearch have no name that passes: ZuZ uses none)
- Secrets Manager secret: `zuz/<environment>/<name>`
- SSM parameter: `/zuz/<environment>/<name>`
- CloudWatch log group: `/zuz/<name>`; for WAF, `aws-waf-logs-zuz-<name>` (WAF requires the `aws-waf-logs-` start)
- SES identity: the domain in `var.domain`, exactly

`tests/prod-legacy-fence.tftest.hcl` reads the modules' name lines (`modules/ecs-service`, `modules/network`, `modules/rds` ...) and
fails if one of them changes, so a rename must change the fence in the same pull request.

## Step 0: the inventory this card is built on

Every named resource `envs/prod` and its modules plan in the fenced services, and the name each follows:

| Service | Resource (module) | Name |
| --- | --- | --- |
| S3 | log bucket (`log-bucket`), web origin bucket (`cloudfront-waf`) | `zuz-prod-logs-<account id>`, `zuz-prod-web-<account id>` |
| RDS | instance, replica, parameter group, subnet group, final snapshot (`rds`) | `zuz-prod`, `zuz-prod-replica`, `zuz-prod`, `zuz-prod`, `zuz-prod-final` |
| Secrets Manager | the secret containers (`secrets`) | `zuz/prod/<name>` |
| SSM | the deploy record, written by the pipeline | `/zuz/prod/deployed-*`, `/zuz/prod/deploy-in-progress` |
| CloudWatch Logs | each service and the migration task (`ecs-service`, `migrate-task`), flow logs and VPN logs (`network`), WAF (`alb`) | `/zuz/<name>`, `/zuz/<name>/vpc-flow-logs`, `/zuz/<name>/client-vpn`, `aws-waf-logs-<name>` |
| SES | identity and configuration set (`ses`, off until `ses_enabled`) | `var.domain`, `zuz-prod` |
| SMS | none (the origination identity is shared, T-1318) | none |
| OpenSearch, Lambda, DynamoDB | none | none (denied outright) |

The actions fenced in each service come from the AWS Service Authorization Reference (the machine-readable copy at
`servicereference.us-east-1.amazonaws.com`): the actions whose resource is a named address. The actions whose resource is `*` are the
ones listed under "left out" above.

## What the fence does not stop (read this)

- **A new `zuz-*` role.** `zuz-deploy` may create a role named `zuz-*`, give it any permissions and assume it (`ManageZuzRoles` in
  `zuz-iam-scope`). That new role is not under this fence, so until T-1314's permission boundary lands the fence can be walked around by
  a reviewed `envs/prod` change that does so. T-1314 must be applied before the first pipeline deploy.
- **The email identity legacy shares.** `var.domain` may be the very identity the older systems also send from (T-1318). This fence lets
  `zuz-deploy` manage that name, so the pipeline could delete or change it. Prod must therefore bring it in with
  `shared_ses_identity_arn` (T-1318) and never let `envs/prod` manage it; do not set `ses_enabled` in prod before then.
- Reads of names (list and describe) and the other items under "left out" above.

## Putting it in place

`aws_iam_role_policy.deploy_legacy_fence` is a change to `zuz-deploy` itself, which is applied by an operator, never by the pipeline
(`zuz-iam-scope` already refuses the role any change to its own policies; `docs/setup/prod-pipeline.md`). It binds nothing until
then. It goes in the same operator apply as the rest of the guarded set, before the first pipeline deploy.

Size: IAM allows 10,240 characters in all the inline policies of one role. `zuz-iam-scope` (about 2,100), `zuz-prod-pipeline-guard`
(about 4,300) and this fence (about 3,550) leave about 340. The test fails before the limit does; a new statement for the role should
go in a managed policy instead.

## Checking it after the apply

Ask IAM what it would say, without touching anything. Replace the bracketed values with real ones (the legacy bucket is the one named
in the old Terraform setup):

```
aws iam simulate-principal-policy \
  --policy-source-arn arn:aws:iam::<prod account id>:role/zuz-deploy \
  --action-names s3:GetObject s3:DeleteObject \
  --resource-arns arn:aws:s3:::<a legacy bucket>/x arn:aws:s3:::zuz-prod-web-<prod account id>/x
```

The legacy bucket must come back `explicitDeny` with `zuz-prod-legacy-fence` as the matched statement; the ZuZ bucket must not be
denied by it. Repeat for one legacy database (`rds:DeleteDBInstance` on `arn:aws:rds:<region>:<prod account id>:db:<name>`) and one
legacy log group. The simulator says what IAM would do; it does not replace watching the first pipeline deploy.

Also check the copy-out paths, where the data would leave a legacy source for a `zuz-*` target. Verify that the request is judged on the
source: the simulator, run on the legacy resource, must come back `explicitDeny` for each of these (if one comes back allowed, the
copy-out path is open and the fence needs a statement for it):

- a database copied out of a legacy snapshot: `rds:RestoreDBInstanceFromDBSnapshot` and `rds:CopyDBSnapshot` on
  `arn:aws:rds:<region>:<prod account id>:snapshot:<a legacy snapshot>`; a replica of a legacy database: `rds:CreateDBInstanceReadReplica`
  on `...:db:<a legacy database>`; a point-in-time restore of a legacy database: `rds:RestoreDBInstanceToPointInTime` on the same
  `...:db:<a legacy database>` (the source);
- objects copied out of a legacy bucket: `s3:GetObject` on `arn:aws:s3:::<a legacy bucket>/x` (a copy reads the source with this action);
- a secret copied out: `secretsmanager:GetSecretValue` and `secretsmanager:ReplicateSecretToRegions` on a legacy secret;
- a parameter or log group read out: `ssm:GetParameter` on a legacy parameter, `logs:GetLogEvents` on a legacy log group.

`rds-db:connect` (logging in to a database with an IAM token) is refused for every database, ZuZ's included: its address holds a
generated id, not a name. The databases use passwords, so this loses nothing.

## How to see a denial in CloudTrail

When the fence refuses a request, CloudTrail records it. In the prod account's CloudTrail console, open Event history and filter on
User name `zuz-deploy` (or the session name `terraform-prod`), or search the logs for `errorCode`. The record has
`"errorCode": "AccessDenied"` (or `Client.UnauthorizedOperation` for some services) and a message ending
`with an explicit deny in an identity-based policy: ... zuz-prod-legacy-fence`. `eventSource` and `eventName` say which service and
action, and the request parameters say which resource. A refused plan or deploy shows the same text in Terraform's output. If a
resource ZuZ owns is refused, its name breaks the rule above: rename it, or (for a genuinely new kind of name) change the fence in a
reviewed pull request.

## Part 2 (T-1313): servers, networks and the services with generated ids

T-1312 fences by name. EC2 and VPC, KMS, ACM, CloudFront and AWS Backup plans name resources by a generated id (`i-...`, `sg-...`, a key
id), so a name cannot fence them; a tag can. The older systems carry no `Project` tag and everything `envs/prod` creates carries
`Project = zuz` (the provider's `default_tags`, from `local.tags`, on every provider that creates resources in the prod account; the
tests check that no module sets its own provider or tag). ELB, ECS, WAF, SNS, CloudWatch and Backup vaults keep a name in the address, so
they use the T-1312 name rule with `zuz-prod*`.

The statements are two **customer-managed policies attached to `zuz-deploy`**, not inline: its inline policies are full (T-1312 left
about 340 of IAM's 10,240), a managed policy holds 6,144. `zuz-prod-tag-fence` (EC2/VPC, the tag-hijack rules, about 4,600 characters)
and `zuz-prod-service-fence` (KMS, ACM, CloudFront, Backup plans by tag; ELB, ECS, WAF, SNS, CloudWatch, Backup vaults by name; about
4,900). Both are in `envs/prod/main.tf` (`local.tag_fence_*`, outputs `tag_fence_policies` and `tag_fence_statements` for T-1314).

### The rule

- **Change an existing thing:** only if it is tagged `Project = zuz` (tag services) or named `zuz-prod*` (name services). Anything else is
  refused: instances, volumes, security groups, VPCs, subnets, load balancers, keys, certificates, distributions, ECS clusters ...
- **Create:** the request must carry `Project = zuz` (EC2 and the other tag creates; the Terraform provider does this from
  `default_tags`). A create without the tag, or with another value, is refused. Building in, attaching to or copying from a legacy VPC,
  subnet, security group, transit gateway, volume, snapshot or image is refused too, tag or not (the parent must be tagged).
- **No tag hijack:** `ec2:CreateTags` that sets `Project` on a resource not already tagged `zuz` is refused, except as part of a create
  (EC2 marks those with `ec2:CreateAction`). The other services' tag actions are plain writes on the resource, refused on an untagged one.
  No tag action may remove the `Project` key.
- **The fence protects itself:** `DenyGuardedRoles` (in `zuz-iam-scope`) already refuses `zuz-deploy` any attach or detach of a policy on
  itself; `DenyFencePolicyChanges` (in the tag policy) refuses any new version, default version or delete of either policy. `zuz-deploy`
  holds no Allow for those anyway. The tag policy allows reads of both policies so a pipeline plan can refresh them. `guard.sh`'s list
  does not name the policies yet (T-1387).

### Step 0: which actions each service can judge (from the Service Authorization Reference)

| Service | By | Notes |
| --- | --- | --- |
| EC2 and VPC | tag (`aws:ResourceTag`, `aws:RequestTag`) | every write verb; parents of a create listed per statement |
| KMS | tag on the key | all key actions but Describe/Get/List; `CreateKey` needs the request tag |
| ACM | tag on the certificate | `RequestCertificate`/`ImportCertificate` need the request tag |
| CloudFront | tag on distributions, functions, VPC origins | the other types (cache and origin policies, access controls, response headers policies) have no tag: residual |
| Backup | tag on plans, frameworks, report plans, recovery points; name on vaults | |
| ELB | name (`loadbalancer/*/zuz-prod*/*`, target groups, listeners, rules) | creates carry the tag |
| ECS | name (`cluster/zuz-prod*`, `service/zuz-prod*/*`, tasks, task definitions) | SAR gives cluster and service actions no tag key |
| WAF | name (`*/webacl/zuz-prod*/*`, IP sets, rule groups) | `AssociateWebACL` names the ALB too: both must be ZuZ's |
| SNS, CloudWatch | name (`zuz-prod*` topics, alarms, dashboards) | the `dataset` type is left out |

### Left out on purpose (residual risk, left to PowerUserAccess)

- Reads: Describe/Get/List calls (Terraform refresh needs them), except `ec2:GetPasswordData` and `ec2:GetConsole*`.
- The source of `ec2:CopySnapshot` and `ec2:CopyImage` (SAR lists only the new resource): a legacy snapshot can be copied into a
  ZuZ-tagged copy.
- Parents ZuZ does not use: IPAM, local gateways, Verified Access, route servers, capacity reservations ...
- Resource types with no tag and no name in SAR: CloudFront cache, origin request, response headers policies, origin access controls and
  identities, key groups, public keys.
- Other ways onto a legacy host: `ssm:StartSession`, `ssm:SendCommand`, `ec2-instance-connect:SendSSHPublicKey` (not in this fence).
- A pure create names no resource, so a name-service create is checked only for the tag, not for a legacy-looking name.
- `RunInstances` / `CreateFleet` with an existing legacy network interface (ENI) is judged on the interface's tag only if the request names it as a resource; not closed here.
- Public and Marketplace AMIs (no tag, no account) are refused by the tag rule; ZuZ uses its own images.
- AWS-managed KMS keys (`alias/aws/*`) carry no tag, so `zuz-deploy` is refused their use. A `kms:ResourceAliases` exemption is the option; `envs/prod` uses none today.
- `ecs:Put*` and `cloudwatch:Put*` are denied on the name rule, which also denies their `Resource: *` actions (`PutAccountSetting`, `PutMetricData`); unused today.
- `ec2:DeleteTags` with no `Tags` removes every user tag and `aws:TagKeys` is then absent: refused by its own statement (`TagEc2DeleteAllTags`, `Null aws:TagKeys`).
- `aws_default_security_group` adopts the VPC's untagged default group: its first tagging is an operator apply (the tag-hijack rule
  refuses it from the pipeline).

### Creates the pipeline WILL be refused (operator apply needed)

KMS keys, ACM certificates, CloudFront distributions and Backup plans are tagged by their own service's tag action, and none of them has a
create-action key (`ec2:CreateAction` is EC2 only). The fence cannot tell tagging a new object from tagging someone else's, so it denies
both. The Service Authorization Reference authorises these creates on: `backupPlan*` for `backup:CreateBackupPlan` (and `backupVault*` for
`CreateBackupVault`), `certificate*` for `acm:AddTagsToCertificate` and `acm:ImportCertificate`, nothing for `acm:RequestCertificate` and
`cloudfront:CreateDistribution` (KMS not fetched here). The tag step on the new object is the part refused (probes
`zuz_backup_plan_create`, `acm_tag_new_certificate`, `cloudfront_tag_new_distribution`, `kms_tag_new_key`, all `denied`).

Impact:

- `aws_acm_certificate.this` and `.edge` use `create_before_destroy`: a certificate replacement through the pipeline is refused at the
  create, so it fails safely before anything is destroyed. The certificate stays as it is until an operator applies the replacement.
- New KMS keys, CloudFront distributions and Backup plans are created by an operator apply (with the operator's own role). After that the
  pipeline changes them, because they carry `Project = zuz`.

After the first operator apply, in the IAM policy simulator check that `zuz-deploy` CAN update and use the ZuZ-tagged ACM certificate
(`acm:AddTagsToCertificate` is refused only on a certificate not tagged `zuz`, `acm:DescribeCertificate` and `acm:DeleteCertificate` allowed),
CloudFront distribution (`cloudfront:UpdateDistribution`) and Backup plan (`backup:UpdateBackupPlan`), and that it CANNOT do the same on an
untagged one.

### Unverified against AWS (check in the first operator apply and the simulator)

- The resource IAM evaluates for creates and for multi-resource actions (the evaluator in `tests/fence-evaluator` is our reading of IAM).
- ECS, ELB and WAF create-time tagging uses names that are known, so it should pass.

### Owner check before the first `envs/prod` apply

In every allowed region run `aws resourcegroupstaggingapi get-resources --tag-filters Key=Project,Values=zuz` (read only). It must
return no legacy resource: any legacy resource already tagged `Project = zuz` is inside the fence's reach.

### Checking it after the apply

`aws iam simulate-principal-policy --policy-source-arn arn:aws:iam::<prod account id>:role/zuz-deploy` with
`ec2:StopInstances` on the legacy host (no context: must be `explicitDeny`), the same with
`--context-entries ContextKeyName=aws:ResourceTag/Project,ContextKeyValues=zuz,ContextKeyType=string` on a ZuZ instance (not denied by
the two policies), `ec2:CreateTags` on the legacy host with `aws:RequestTag/Project=zuz` (denied), `kms:Decrypt` on a legacy key, and
`ecs:UpdateService` on a legacy service.

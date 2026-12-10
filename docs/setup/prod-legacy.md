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
| SES (manage actions) | the identity `var.domain`, configuration sets `zuz-*` | `ses:Send*` is not in this fence: the send fence below (T-1318) judges it |
| SMS (End User Messaging, `sms-voice:`, manage actions) | configuration sets `zuz-*`, pools `zuz-*` | pools and phone numbers have generated ids, so in practice every pool change is an operator's; `sms-voice:SendTextMessage` is not in this fence: the send fence below (T-1318) judges it |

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
  (T-0083), **SES and SMS sending** (T-1318, the last section of this page).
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
| SMS | none (the origination identity is shared, T-1318: named by ARN, never created) | none |
| OpenSearch, Lambda, DynamoDB | none | none (denied outright) |

The actions fenced in each service come from the AWS Service Authorization Reference (the machine-readable copy at
`servicereference.us-east-1.amazonaws.com`): the actions whose resource is a named address. The actions whose resource is `*` are the
ones listed under "left out" above.

## What the fence does not stop (read this)

- **A new `zuz-*` role, against legacy resources.** `zuz-deploy` may create a role named `zuz-*` and give it permissions
  (`ManageZuzRoles` in `zuz-iam-scope`). Since T-1314 every such role must carry `zuz-prod-boundary`, and since T-1401 (owner decision
  2026-12-10, "option 1 with a positive allow-list") that boundary is an **allow-list**: one `Allow` of `ecr`, `logs`, `secretsmanager`,
  `kms`, `ses` and `sms-voice` (the services the runtime roles use; the audit is in `specs/tasks/T-1401.md`), so a role created under it
  can use no other service at all (no S3, RDS, SSM, DynamoDB, Lambda, EC2, Route 53, SQS, no pipeline, no IAM, no `sts:AssumeRole`).
  Inside the list: secrets and log groups only by ZuZ name (the same patterns as this fence, `local.legacy_fence_zuz_names`), SES and SMS
  only through the send allow-list (`local.send_fence_allowed`; the shared identity and number are send-only, `SendFenceManage`), KMS only
  on keys tagged `Project = zuz` (`TagKms`); plus `DenyIamWrites`, `DenyDeployRoles`, `DenyBreakGlassAlarm`, `DenyPipelineData` and
  `ArtifactKey` (the pipeline's parameters, bucket, secret and key). The tests hold the boundary to every probe of this fence and of the
  send fence (`tests/prod-legacy-fence.tftest.hcl`). It is about 3,900 characters of the 6,144 allowed.
  `zuz-prod-backup` and the RDS Enhanced Monitoring role carry `zuz-prod-service-role-boundary` instead (`Allow *`, `DenyIamWrites`, `DenyDeployRoles`, `DenyBreakGlassAlarm` and the whole pipeline guard, the same statements `zuz-prod-boundary` carries or refuses by its ceiling, about 5,160 characters of the 6,144 allowed):
  AWS Backup needs ec2, dynamodb, rds, `awsbackup:*` snapshot names and the copy into the shared account's vault, and Enhanced Monitoring
  writes the account-wide `RDSOSMetrics` log group. `zuz-prod-boundary-guard` refuses `zuz-deploy` any change to those two roles (`DenyServiceRoleChanges`: trust,
  policies, attach and detach, boundary, tags, and `iam:DeleteRole`), so no other principal can use their exemption; an operator applies them (`guard.sh` refuses a plan that touches them).
  Residuals, stated plainly: (1) the migrate task's execution role reads RDS's managed master secret (`rds!db-<id>`), which is not a ZuZ
  name, so the boundary's secret fence carves out `secret:rds!db-*` for reads only (`RdsSecretsReadOnly` denies every action but
  `GetSecretValue` and `DescribeSecret` on them: no policy change, rotation, overwrite or delete); a legacy RDS-managed master secret matches
  the pattern too, so it can be read, not changed, and the KMS tag fence stops that read only if the secret uses a customer key without the
  `Project` tag (UNVERIFIED against AWS). (2) A principal that holds
  `backup:StartBackupJob` can still pass `zuz-prod-backup` to back up a legacy RDS instance into the zuz vault; this already existed and is
  not made worse. (3) `kms:CreateKey` and tag-on-create are not in the boundary (zuz-deploy's own tag fence still denies them). (4) Adding
  a service to the allow-list (a document store needs `s3`, say) is an operator edit of `local.boundary_allow_actions` and must bring its
  name fence (`local.legacy_fence_zuz_names` has s3, rds, ssm ready; a test refuses the list without it). T-1314 must be applied before the first pipeline deploy.
- **The email identity legacy shares.** `var.domain` may be the very identity the older systems also send from (T-1318). This fence lets
  `zuz-deploy` manage that name when it equals `var.domain`, so the pipeline could delete or change it. Prod must therefore bring it in
  with `shared_ses_identity_arn` (T-1318: the send fence below denies every manage action on it) and never let `envs/prod` manage it;
  do not set `ses_enabled` in prod without it.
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
`backup_create_plan_untagged_new_resource`, `acm_tag_new_certificate`, `cloudfront_tag_new_distribution`, `kms_tag_new_key`, all `denied`).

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

## Part 3 (T-1318): the SES identity and SMS number legacy shares

The prod account's toll-free SMS number and its SES identity serve the older systems and ZuZ alike. `envs/prod` never creates, imports or
manages them: they come in by ARN in tfvars (`shared_ses_identity_arn`, and the number in `eum_send_resource_arns`), `module.ses` plans no
identity, DKIM or MAIL FROM resource for them, and nothing in ZuZ's state could destroy them. This part says what `zuz-deploy` may still
do with them: **send, and nothing else.**

The name rule of the first part cannot say this: a phone number has a generated id (`phone-0123abcd...`), so no number matches `zuz-*`,
and a name rule would refuse ZuZ's own text messages. The fence therefore names ARNs instead, in a third managed policy,
`zuz-prod-send-fence`, attached to `zuz-deploy` (the inline policies hold about 9,900 of 10,240 and the two tag policies about 5,000 of
6,144 each, so it does not fit there; this one is about 1,400). It has two Deny statements:

| Statement | Refuses | Except |
|---|---|---|
| `SendFenceSend` | every `ses:Send*` and `sms-voice:Send*` | on ZuZ's identity (`var.domain`), the shared identity, ZuZ's SES configuration sets (`zuz-prod`, and `ses_configuration_set` when named) and exactly the ARNs in `eum_send_resource_arns` |
| `SendFenceManage` | every action except the six sends (`ses:SendEmail`, `SendRawEmail`, `SendBulkEmail`, `SendTemplatedEmail`, `SendBulkTemplatedEmail`, `sms-voice:SendTextMessage`) | nothing, on the shared identity and the `eum_send_resource_arns`: no re-verify, DKIM or MAIL FROM change, delete, tag or untag, number release, update or re-association, opt-out or configuration-set write |

It also refuses `iam:CreatePolicyVersion`, `SetDefaultPolicyVersion`, `DeletePolicyVersion` and `DeletePolicy` on itself, and allows reads
of itself so a plan can refresh it, as the two tag policies do. `SendFenceManage` exists only when a shared ARN is named.

Why the allow-lists are what they are (Service Authorization Reference, read 2026-12-10):

- SES `SendEmail` (`SendRawEmail` is mapped to it) is authorised on the identity (required) and, when the call names one, the configuration
  set; so the allow-list has both, and a list with only the identity would refuse ZuZ's own mail. The call may also name a stored template,
  which ZuZ does not use: add its ARN if it ever does.
- AWS End User Messaging SMS and voice v2 `SendTextMessage` is authorised on the phone number, sender id, pool, configuration set and
  protect configuration, none of them required. The adapter's call passes the origination identity and, when set, the configuration set,
  so those are what `eum_send_resource_arns` must name (the variable refuses an ARN of any other type, a wildcard, and a list with no
  origination identity). The opt-out list is not in that row. The card named it; it is not accepted, because listing it would only widen
  the carve-out for nothing.
- UNVERIFIED against AWS: whether a send that names a pool is also authorised on the phone number the pool picks. If it is, list the
  number as well. The first real send after the apply shows it in CloudTrail as an `AccessDenied` naming the resource.

What this part does not do: it does not stop the pipeline's `zuz-deploy` **sending** through the shared identity or number (that is the
carve-out; the task roles do the same), and it does not rotate anything. Rotating DKIM keys or DNS records, or changing the number's
registration, is the identity's owner's process, outside Terraform. `T-1401`'s boundary reuses `local.send_fence_allowed` and `SendFenceManage` (verbatim), so the
boundary carries the same carve-out (its probes are this file's, run against the boundary too).

Open owner question: who owns the number and the identity, legacy (ZuZ only sends, as built here), ZuZ (a later card imports them and
moves the manage rights), or a split (ZuZ gets its own and this part goes away). Until it is answered, treat both as legacy's.

### Putting it in place and checking it

`aws_iam_policy.deploy_send_fence` and its attachment change `zuz-deploy`, so an operator applies them with the rest of the guarded
set, before the first pipeline deploy. `guard.sh`'s list should name them (T-1387 does the same for the tag policies).

After the apply: `aws iam simulate-principal-policy --policy-source-arn arn:aws:iam::<prod account id>:role/zuz-deploy` with
`ses:SendEmail` on the shared identity together with ZuZ's configuration set (not denied by this policy), the same on a legacy identity
or configuration set (`explicitDeny`), `sms-voice:SendTextMessage` on the shared number with ZuZ's SMS configuration set (not denied)
and on another number (`explicitDeny`), and `sms-voice:ReleasePhoneNumber` and `ses:DeleteEmailIdentity` on the shared ARNs
(`explicitDeny`).

## Part 4 (T-1316): account-wide controls wait for the legacy audit

Three controls act on the whole prod account, legacy systems included, so all are off until the owner has run the audit below and
flipped their gate:

| Control | Gate | Default | What it would do to legacy |
| --- | --- | --- | --- |
| The guardrail SCP (region allow-list, trail protection, no `PutAccountPublicAccessBlock`), T-1306 | `attach_region_scp_to_prod` in `envs/shared` | false | deny changes to a legacy resource in a region off the list; freeze a trail that is not the organization trail |
| The prod RCP `zuz-prod-external-trust` (T-1301): no `zuz-*` role assumed from outside the organization or through federation | `attach_rcp_to_prod` in `envs/shared` | false | none expected: it names only `role/zuz-*`, and no legacy role may be named that (checked first, `docs/setup/release.md`, "Prod's external-trust RCP") |
| The S3 account public-access block | `manage_account_public_access_block` in `envs/prod` | false | stop public access to every legacy bucket that relies on a public policy, ACL or access point, all at once |

Staging has no legacy systems, so its block stays unconditional. ZuZ's own buckets (the logs bucket, the web bucket, the pipeline's
artifacts bucket) carry their own bucket-level public-access block whatever the gate says.

**Who applies the account block.** T-1306's SCP exempts only `OrganizationAccountAccessRole` from the `s3:PutAccountPublicAccessBlock`
deny, so setting `manage_account_public_access_block = true` is an operator apply of `envs/prod` through that role (T-1311). It works
whether `attach_region_scp_to_prod` is already on or not. A CI apply as `zuz-deploy` never changes the block. The account block is the
only account-level S3 resource in `envs/prod` (a test checks it).

### The audit

`tools/release/prod/legacy-account-audit.sh` only reads: it needs read-only credentials in prod (`ReadOnlyAccess`), the AWS CLI and `jq`,
and every call it makes starts with `describe-`, `list-`, `get-` or `simulate-` (its tests prove it with a stub that refuses anything
else). It checks every enabled region. Give it the SCP's allow-list (the same value as `allowed_regions` in `envs/shared`):

```sh
tools/release/prod/legacy-account-audit.sh --allowed-regions <region,region,...>          # exit 1 on a failing row
tools/release/prod/legacy-account-audit.sh --allowed-regions <region,region,...> --report # print, always exit 0
```

One tab-separated row per finding: level, check, where, resource, detail.

| Row | Meaning | What to do |
| --- | --- | --- |
| `FAIL region` | EC2 instances, Lambda functions, RDS instances, OpenSearch/Elasticsearch domains, SES identities, End User Messaging numbers or S3 buckets (placed by `get-bucket-location`) in a region off the list: the SCP would deny changes to them | move it, or add the region to `allowed_regions` (a reviewed pull request) |
| `FAIL trail` | a CloudTrail trail that is not the organization trail: the SCP's trail protection would freeze it | make it the organization trail, or remove it, with its owner |
| `FAIL public-access` | the account block is not fully on and a bucket has a public policy, ACL grant or an internet access point: turning the block on would cut it | fix the bucket with its owner first; only matters for `manage_account_public_access_block`. Access points are looked up in every enabled region |
| `WARN acls-enabled` | with the account block not fully on, a bucket whose ACLs are enabled (`ObjectOwnership` is not `BucketOwnerEnforced`, or unset): `ignore_public_acls` would also cut public-read object ACLs, which the audit does not read | check those objects by hand, or turn the bucket's ACLs off |
| `INFO account-block` | the account-level block as it is now; not a finding | record it before any change (the back-out needs it) |
| `WARN iam-write` | a user, group or role in prod that holds IAM write rights (`iam:CreateRole`, `UpdateAssumeRolePolicy`, `PutRolePolicy`, `AttachRolePolicy`, `CreatePolicyVersion`, `CreateUser`, `CreateAccessKey` on `*`), with `can-change-OrganizationAccountAccessRole=yes` where it could change that role today | the owner reviews the list before flipping the SCP gate; not a failure, because `ProtectOrganizationAccessRole` removes that path once the SCP binds (`--strict` makes it one) |

Exit codes: 0 no failing row, 1 a failing row (or any row with `--strict`), 2 a usage or read error. A read error is never taken for "no
findings", with or without `--report`. The IAM rows are always listed. The simulation answers for the account's own policies; it does not
model a permission boundary set elsewhere or the SCP itself, which is the point (it shows today's reach). Legacy principals reaching the
pipeline are T-0083's audit, not this one.

### Procedure

For either gate:

1. **Audit.** Run the script as above and read every row, including the `INFO account-block` row: it is the account-level S3 block as it is
   now (none, or the four settings). Write it down; step 4 and the back-out need it. Resolve the `FAIL` rows with their owners. A
   `WARN acls-enabled` row marks a bucket whose ACLs are on: the block's `ignore_public_acls` would also cut public-read **object** ACLs,
   which the audit cannot read, so check those objects by hand (or turn the bucket's ACLs off) before the block gate.
2. **Plan before.** `terraform plan -out before.tfplan` of `envs/prod` and of `envs/shared`, both with the gates false (the defaults).
   Keep the files.
3. **Apply and check** as below, for the gate you are flipping.
4. **Check.** Run the audit again, then the owner's legacy smoke checks: Metabase reachable, Lambda invocations succeeding, mail and SMS
   sending.

**The SCP gate** (`envs/shared`, applied from club-shared). Save both plans with the same variables (the flags you use for
`envs/prod`, for instance the `-var-file` kept outside the repository):

```sh
# 2. before the flip (gate false, the default): run once, keep the files
( cd infra/terraform/envs/prod   && terraform plan -out ../../../../before-prod.tfplan   <envs/prod vars> )
( cd infra/terraform/envs/shared && terraform plan -out ../../../../before-shared.tfplan <envs/shared vars> )

# 3. the flip: plan, and read it
( cd infra/terraform/envs/shared && terraform plan -out ../../../../scp.tfplan <envs/shared vars> -var attach_region_scp_to_prod=true -var prod_account_joined=true )
terraform -chdir=infra/terraform/envs/shared show -json ../../../../scp.tfplan |
  jq -e '[.resource_changes[] | select(.change.actions != ["no-op"])] | length == 1 and .[0].type == "aws_organizations_policy_attachment" and .[0].change.actions == ["create"]'
```

The `jq` check must print `true`: exactly one change, a new `aws_organizations_policy_attachment`, nothing else. Anything more or
different: stop. Apply the saved `scp.tfplan`, run the audit and the legacy smoke checks (step 4), then **plan after**:

```sh
( cd infra/terraform/envs/prod && terraform plan -out ../../../../after-prod.tfplan <the same envs/prod vars as before> )
changes() { terraform -chdir=infra/terraform/envs/prod show -json "$1" | jq -S '[.resource_changes[] | {address, actions: .change.actions}] | sort_by(.address)'; }
diff <(changes ../../../../before-prod.tfplan) <(changes ../../../../after-prod.tfplan) && echo "prod plan unchanged"
```

(Run every command from the repository root; the plan files are saved there, and `-chdir` makes the relative paths resolve.) The two lists of `resource_changes` must be identical: the SCP has changed
nothing that ZuZ plans in prod. If they differ, or a smoke check fails, **detach the SCP at once**: re-apply `envs/shared` with
`attach_region_scp_to_prod=false`, run the audit and smoke checks again, and read the difference before trying again. Back out the same
way at any later time.

**The RCP gate** (`envs/shared`, applied from club-shared; T-1301). The same procedure as the SCP gate with `attach_rcp_to_prod` (also
needs `prod_account_joined=true`; independent of the SCP gate). First confirm no legacy role in prod is named `zuz-*` and the roles'
trusts match the inventory (`docs/setup/release.md`, "Prod's external-trust RCP"). The merged card is applied with the gate off first (the policy exists, unattached), so the flip plan below holds to exactly one change; and the staging CloudTrail evidence of `release.md` ("Evidence before the gate flips") must be in hand. That evidence counts only with its precondition proved from club-shared: staging's `zuz-staging-external-trust`, with `DenyServiceAssumeRoleFromOutsideOrganization` in its content, attached before the window it reads; without that proof it is a STOP. Plan before as in step 2, then:

```sh
( cd infra/terraform/envs/shared && terraform plan -out ../../../../rcp.tfplan <envs/shared vars> -var attach_rcp_to_prod=true -var prod_account_joined=true )
terraform -chdir=infra/terraform/envs/shared show -json ../../../../rcp.tfplan |
  jq -e '[.resource_changes[] | select(.change.actions != ["no-op"])] | length == 1 and .[0].type == "aws_organizations_policy_attachment" and .[0].change.actions == ["create"]'
```

It must print `true`. Apply the saved plan, run the post-apply probes of `docs/setup/release.md` (the ECS, Backup, monitoring, flow-log and pipeline
roles still assume; `zuz-break-glass` still assumes from a club-shared session) and the audit and smoke checks, then plan `envs/prod` after and
compare with the before plan exactly as for the SCP. **Back-out:** re-apply `envs/shared` with `attach_rcp_to_prod=false` (or detach the policy
from club-shared, a stopgap). Read the difference before trying again.

**The account-block gate** (`envs/prod`, an operator apply as `OrganizationAccountAccessRole`).

**Before a: close the window.** Disable the transition into the prod pipeline's deploy stage (or approve no pending release) until step d
passes.

a. **Does a block exist already?** Read the `INFO account-block` row (or `aws s3control get-public-access-block --account-id <prod id>`).
   - *None:* the apply creates it.
   - *One exists:* import it first, so Terraform adopts it rather than creating over it:
     `terraform import -var manage_account_public_access_block=true <the same -var flags as the plan> 'aws_s3_account_public_access_block.this[0]' <prod account id>`.
b. **Plan** `envs/prod` with `-var manage_account_public_access_block=true`. Expected: exactly one `aws_s3_account_public_access_block.this[0]`
   and nothing else, a create when there was no block, an in-place update (settings to true) when it was imported. Apply that saved plan.
c. **Make the gate stick, in the same sitting.** The prod pipeline plans `envs/prod` from the values in SSM
   `/zuz/prod/pipeline/terraform-vars` (`docs/setup/prod-pipeline.md`, "Parameters"), not from your `-var`. If the value is missing
   there, the next pipeline plan sees the gate false and plans to **destroy** the block, and a destroy calls `DeletePublicAccessBlock`,
   leaving the account with no block at all (or failing under the SCP). So add the line `manage_account_public_access_block = true`
   to that parameter (read it, append the line, `aws ssm put-parameter --overwrite`), and to the GitHub environment `prod`'s
   `TERRAFORM_VARS` wherever the deploy workflow still reads it (`docs/setup/deploy.md`).
d. **Verify with the pipeline's own vars, not yours.** Write the parameter's value to a `*.auto.tfvars` file, plan `envs/prod` with it
   and the release's `image_tag` and `image_digests`, and check the plan shows no change to `aws_s3_account_public_access_block.this[0]`:
   `terraform show -json plan | jq -e '[.resource_changes[] | select(.address=="aws_s3_account_public_access_block.this[0]") | .change.actions] == [["no-op"]]'`.
   Repeat this check after any later edit of the parameter: the parameter and the state can drift apart, and Terraform never reads the
   parameter back. Then re-enable the deploy-stage transition.
e. **Plan after.** A plan of `envs/prod` with the same variables as step 2 plus the gate must be empty.

**Back-out of the account block: never `terraform destroy` and never set the gate false while the resource is in state.** Either deletes
the account's block (`DeletePublicAccessBlock`), including one that existed before ZuZ. In this order: (1) operator, `terraform state rm
'aws_s3_account_public_access_block.this[0]'` (the account keeps the block as it now stands); (2) remove the line from the SSM parameter and
`TERRAFORM_VARS`; (3) if the settings must go back to what step 1 recorded, set them as the operator with `aws s3control
put-public-access-block --account-id <prod id> --public-access-block-configuration ...` (or delete the block with
`delete-public-access-block` only if step 1 recorded none), outside Terraform; (4) a plan of `envs/prod` shows no change to the block.

Neither gate is flipped by a card or by CI: the owner flips them.

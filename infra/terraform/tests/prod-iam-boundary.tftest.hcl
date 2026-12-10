# T-1314, option D (owner decision 2026-12-10): prod's permission boundary, the IAM half. Every zuz-* role envs/prod creates, other
# than zuz-deploy and zuz-break-glass, carries zuz-prod-boundary: Allow * (a ceiling that grants nothing) minus every IAM write and
# minus passing or assuming the two guarded roles, the equivalents of staging's DenyIamWrites and DenyDeployRoles (T-0039). The legacy,
# tag and send fences are NOT in the boundary yet (a boundary is one managed policy of at most 6,144 characters, and the fences would
# also refuse AWS Backup's own work): the follow-up card in specs/tasks/T-1314.md designs that. zuz-deploy gets the matching denies in a
# small managed policy of its own (zuz-prod-boundary-guard; its inline policies have no room): no zuz-* role may be created, or have
# its policies or boundary changed, unless it carries zuz-prod-boundary, no boundary may be removed, and neither policy may change.
# The boundary also carries the break-glass alarm deny and the T-0085 pipeline guard's statements (the same locals as zuz-deploy's own), so
# a role zuz-deploy creates, trusts to itself and assumes cannot do what those protect. Providers are mocked, so nothing reaches AWS. The fence evaluator judges the guard policy's rendering against fixed probes.
# T-1405 (split out of T-1401, 2026-12-10): zuz-prod-backup and the RDS Enhanced Monitoring role carry zuz-prod-service-role-boundary (Allow *, the IAM denies), and the guard policy exempts them from zuz-prod-boundary and refuses zuz-deploy any change to them.
# Not covered: that AWS accepts iam:CreateRole under these statements (the operator's post-apply check does).

mock_provider "aws" {
  mock_resource "aws_acm_certificate" {
    defaults = { arn = "arn:aws:acm:il-central-1:333333333333:certificate/00000000-0000-0000-0000-000000000000" }
  }
  mock_resource "aws_acm_certificate_validation" {
    defaults = { certificate_arn = "arn:aws:acm:il-central-1:333333333333:certificate/00000000-0000-0000-0000-000000000000" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "333333333333" }
  }
}

mock_provider "aws" {
  alias = "dr"
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "333333333333" }
  }
}

mock_provider "aws" {
  alias = "ses"
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "333333333333" }
  }
}

# T-1307: the roots' aws.edge provider (CloudFront, us-east-1), mocked so it never looks for real credentials.
mock_provider "aws" {
  alias = "edge"
  mock_data "aws_region" { defaults = { name = "us-east-1" } }
}

mock_provider "aws" {
  alias = "dns"
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "333333333333" }
  }
}

# infra/preview creates the PR's database with a null_resource; its provisioners do not run in a plan.


# A real apply knows the boundary's ARN; the mock is given the one AWS would return, so the plans below can compare it.
override_resource {
  target = aws_iam_policy.deploy_boundary
  values = { arn = "arn:aws:iam::333333333333:policy/zuz-prod-boundary" }
}

override_resource {
  target = aws_iam_policy.pipeline_boundary
  values = { arn = "arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary" }
}

override_resource {
  target = aws_iam_policy.deploy_boundary_guard
  values = { arn = "arn:aws:iam::333333333333:policy/zuz-prod-boundary-guard" }
}

override_resource {
  target = aws_iam_policy.service_role_boundary
  values = { arn = "arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary" }
}

variables {
  boundary_probes = {
    pipeline_approve               = { action = "codepipeline:PutApprovalResult", resource = "arn:aws:codepipeline:eu-west-1:333333333333:zuz-prod-release/Approve/Manual", denied = true }
    pipeline_start                 = { action = "codepipeline:StartPipelineExecution", resource = "arn:aws:codepipeline:eu-west-1:333333333333:zuz-prod-release", denied = true }
    pipeline_update                = { action = "codepipeline:UpdatePipeline", resource = "arn:aws:codepipeline:eu-west-1:333333333333:zuz-prod-release", denied = true }
    pipeline_read_stays_open       = { action = "codepipeline:GetPipelineState", resource = "arn:aws:codepipeline:eu-west-1:333333333333:zuz-prod-release", denied = false }
    pipeline_other_not_judged      = { action = "codepipeline:StartPipelineExecution", resource = "arn:aws:codepipeline:eu-west-1:333333333333:zuz-other", denied = false }
    build_deploy_start             = { action = "codebuild:StartBuild", resource = "arn:aws:codebuild:eu-west-1:333333333333:project/zuz-prod-deploy", denied = true }
    build_verify_update            = { action = "codebuild:UpdateProject", resource = "arn:aws:codebuild:eu-west-1:333333333333:project/zuz-prod-verify", denied = true }
    build_other_start_not_judged   = { action = "codebuild:StartBuild", resource = "arn:aws:codebuild:eu-west-1:333333333333:project/zuz-other", denied = false }
    pipeline_role_passrole         = { action = "iam:PassRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-pipeline-deploy", denied = true }
    pipeline_params_put            = { action = "ssm:PutParameter", resource = "arn:aws:ssm:eu-west-1:333333333333:parameter/zuz/prod/pipeline/terraform-vars", denied = true }
    other_param_put_not_judged     = { action = "ssm:PutParameter", resource = "arn:aws:ssm:eu-west-1:333333333333:parameter/zuz/prod/other", denied = false }
    artifact_bucket_put            = { action = "s3:PutObject", resource = "arn:aws:s3:::zuz-prod-pipeline-artifacts-333333333333/source/x.zip", denied = true }
    artifact_bucket_policy         = { action = "s3:PutBucketPolicy", resource = "arn:aws:s3:::zuz-prod-pipeline-artifacts-333333333333", denied = true }
    other_bucket_put_not_judged    = { action = "s3:PutObject", resource = "arn:aws:s3:::zuz-prod-logs-333333333333/x", denied = false }
    artifact_key_disable           = { action = "kms:DisableKey", resource = "arn:aws:kms:eu-west-1:333333333333:key/11111111-1111-1111-1111-111111111111", denied = true, context = { "kms:ResourceAliases" = ["alias/zuz-prod-pipeline-artifacts"] } }
    other_key_disable_not_judged   = { action = "kms:DisableKey", resource = "arn:aws:kms:eu-west-1:333333333333:key/11111111-1111-1111-1111-111111111111", denied = false }
    artifact_key_alias_delete      = { action = "kms:DeleteAlias", resource = "arn:aws:kms:eu-west-1:333333333333:alias/zuz-prod-pipeline-artifacts", denied = true }
    github_secret_put              = { action = "secretsmanager:PutSecretValue", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/pipeline/github-read-token-AbCdEf", denied = true }
    assume_break_glass             = { action = "sts:AssumeRole", resource = "arn:aws:iam::333333333333:role/zuz-break-glass", denied = true }
    assume_access_role             = { action = "sts:AssumeRole", resource = "arn:aws:iam::333333333333:role/OrganizationAccountAccessRole", denied = true }
    assume_task_role_not_judged    = { action = "sts:AssumeRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-api-il-task", denied = false }
    connection_delete              = { action = "codeconnections:DeleteConnection", resource = "arn:aws:codeconnections:eu-west-1:333333333333:connection/abc", denied = true }
    alarm_rule_delete              = { action = "events:DeleteRule", resource = "arn:aws:events:eu-west-1:333333333333:rule/zuz-prod-break-glass-assumed", denied = true }
    alarm_rule_retarget            = { action = "events:PutTargets", resource = "arn:aws:events:eu-west-1:333333333333:rule/zuz-prod-access-role-assumed", denied = true }
    other_rule_put_not_judged      = { action = "events:PutRule", resource = "arn:aws:events:eu-west-1:333333333333:rule/zuz-prod-other", denied = false }
    iam_inline_star_policy         = { action = "iam:PutRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-prod-api-il-task", denied = true }
    iam_passrole_deploy            = { action = "iam:PassRole", resource = "arn:aws:iam::333333333333:role/zuz-deploy", denied = true }
    iam_passrole_task_stays_open   = { action = "iam:PassRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-api-il-task", denied = false }
    runtime_logs_stay_open         = { action = "logs:PutLogEvents", resource = "arn:aws:logs:eu-west-1:333333333333:log-group:/zuz/prod/api:log-stream:x", denied = false }
    runtime_secret_read_stays_open = { action = "secretsmanager:GetSecretValue", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/db-app-password-AbCdEf", denied = false }
    backup_copy_stays_open         = { action = "backup:StartCopyJob", resource = "arn:aws:backup:eu-west-1:333333333333:backup-vault:zuz-prod", denied = false }
  }

  # The two service roles' probes (T-1401): what AWS Backup and RDS Enhanced Monitoring do, which zuz-prod-boundary refuses. The service-role
  # boundary allows them; the same set against zuz-prod-boundary is the broken version (a backup role on the wrong boundary).
  service_probes = {
    backup_copy_to_the_locked_vault       = { action = "backup:StartCopyJob", resource = "arn:aws:backup:eu-central-1:222222222222:backup-vault:zuz-locked", denied = false }
    backup_start_job                      = { action = "backup:StartBackupJob", resource = "arn:aws:backup:eu-west-1:333333333333:backup-vault:zuz-prod", denied = false }
    backup_rds_snapshot_awsbackup_name    = { action = "rds:CreateDBSnapshot", resource = "arn:aws:rds:eu-west-1:333333333333:snapshot:awsbackup:job-0123456789ab", denied = false }
    backup_rds_describe                   = { action = "rds:DescribeDBInstances", resource = "*", denied = false }
    backup_ec2_snapshot                   = { action = "ec2:CreateSnapshot", resource = "arn:aws:ec2:eu-west-1::snapshot/*", denied = false }
    backup_dynamodb_backup                = { action = "dynamodb:CreateBackup", resource = "arn:aws:dynamodb:eu-west-1:333333333333:table/zuz-prod-lock", denied = false }
    backup_restore_passes_a_role          = { action = "iam:PassRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = false }
    monitoring_creates_the_os_metrics_log = { action = "logs:CreateLogGroup", resource = "arn:aws:logs:eu-west-1:333333333333:log-group:RDSOSMetrics", denied = false }
    monitoring_writes_the_os_metrics_log  = { action = "logs:PutLogEvents", resource = "arn:aws:logs:eu-west-1:333333333333:log-group:RDSOSMetrics:log-stream:db-ABCDEFGHIJKLMNOPQRSTUVWXYZ", denied = false }
    teeth_iam_write                       = { action = "iam:PutRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = true }
    teeth_assume_break_glass              = { action = "sts:AssumeRole", resource = "arn:aws:iam::333333333333:role/zuz-break-glass", denied = true }
    teeth_pass_deploy                     = { action = "iam:PassRole", resource = "arn:aws:iam::333333333333:role/zuz-deploy", denied = true }
  }

  # T-1405 review: the probes of the pipeline guard, the alarm and the IAM denies (the set zuz-prod-boundary's own tests used before T-1401's
  # allow-list), which the service-role boundary must still refuse; the same boundary keeps them allowed elsewhere.
  service_guard_probes = {
    pipeline_approve               = { action = "codepipeline:PutApprovalResult", resource = "arn:aws:codepipeline:eu-west-1:333333333333:zuz-prod-release/Approve/Manual", denied = true }
    pipeline_start                 = { action = "codepipeline:StartPipelineExecution", resource = "arn:aws:codepipeline:eu-west-1:333333333333:zuz-prod-release", denied = true }
    pipeline_update                = { action = "codepipeline:UpdatePipeline", resource = "arn:aws:codepipeline:eu-west-1:333333333333:zuz-prod-release", denied = true }
    pipeline_read_stays_open       = { action = "codepipeline:GetPipelineState", resource = "arn:aws:codepipeline:eu-west-1:333333333333:zuz-prod-release", denied = false }
    pipeline_other_not_judged      = { action = "codepipeline:StartPipelineExecution", resource = "arn:aws:codepipeline:eu-west-1:333333333333:zuz-other", denied = false }
    build_deploy_start             = { action = "codebuild:StartBuild", resource = "arn:aws:codebuild:eu-west-1:333333333333:project/zuz-prod-deploy", denied = true }
    build_verify_update            = { action = "codebuild:UpdateProject", resource = "arn:aws:codebuild:eu-west-1:333333333333:project/zuz-prod-verify", denied = true }
    build_other_start_not_judged   = { action = "codebuild:StartBuild", resource = "arn:aws:codebuild:eu-west-1:333333333333:project/zuz-other", denied = false }
    pipeline_role_passrole         = { action = "iam:PassRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-pipeline-deploy", denied = true }
    pipeline_params_put            = { action = "ssm:PutParameter", resource = "arn:aws:ssm:eu-west-1:333333333333:parameter/zuz/prod/pipeline/terraform-vars", denied = true }
    other_param_put_not_judged     = { action = "ssm:PutParameter", resource = "arn:aws:ssm:eu-west-1:333333333333:parameter/zuz/prod/other", denied = false }
    artifact_bucket_put            = { action = "s3:PutObject", resource = "arn:aws:s3:::zuz-prod-pipeline-artifacts-333333333333/source/x.zip", denied = true }
    artifact_bucket_policy         = { action = "s3:PutBucketPolicy", resource = "arn:aws:s3:::zuz-prod-pipeline-artifacts-333333333333", denied = true }
    other_bucket_put_not_judged    = { action = "s3:PutObject", resource = "arn:aws:s3:::zuz-prod-logs-333333333333/x", denied = false }
    artifact_key_disable           = { action = "kms:DisableKey", resource = "arn:aws:kms:eu-west-1:333333333333:key/11111111-1111-1111-1111-111111111111", denied = true, context = { "kms:ResourceAliases" = ["alias/zuz-prod-pipeline-artifacts"] } }
    other_key_disable_not_judged   = { action = "kms:DisableKey", resource = "arn:aws:kms:eu-west-1:333333333333:key/11111111-1111-1111-1111-111111111111", denied = false }
    artifact_key_alias_delete      = { action = "kms:DeleteAlias", resource = "arn:aws:kms:eu-west-1:333333333333:alias/zuz-prod-pipeline-artifacts", denied = true }
    github_secret_put              = { action = "secretsmanager:PutSecretValue", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/pipeline/github-read-token-AbCdEf", denied = true }
    assume_break_glass             = { action = "sts:AssumeRole", resource = "arn:aws:iam::333333333333:role/zuz-break-glass", denied = true }
    assume_access_role             = { action = "sts:AssumeRole", resource = "arn:aws:iam::333333333333:role/OrganizationAccountAccessRole", denied = true }
    assume_task_role_not_judged    = { action = "sts:AssumeRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-api-il-task", denied = false }
    connection_delete              = { action = "codeconnections:DeleteConnection", resource = "arn:aws:codeconnections:eu-west-1:333333333333:connection/abc", denied = true }
    alarm_rule_delete              = { action = "events:DeleteRule", resource = "arn:aws:events:eu-west-1:333333333333:rule/zuz-prod-break-glass-assumed", denied = true }
    alarm_rule_retarget            = { action = "events:PutTargets", resource = "arn:aws:events:eu-west-1:333333333333:rule/zuz-prod-access-role-assumed", denied = true }
    other_rule_put_not_judged      = { action = "events:PutRule", resource = "arn:aws:events:eu-west-1:333333333333:rule/zuz-prod-other", denied = false }
    iam_inline_star_policy         = { action = "iam:PutRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-prod-api-il-task", denied = true }
    iam_passrole_deploy            = { action = "iam:PassRole", resource = "arn:aws:iam::333333333333:role/zuz-deploy", denied = true }
    iam_passrole_task_stays_open   = { action = "iam:PassRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-api-il-task", denied = false }
    runtime_logs_stay_open         = { action = "logs:PutLogEvents", resource = "arn:aws:logs:eu-west-1:333333333333:log-group:/zuz/prod/api:log-stream:x", denied = false }
    runtime_secret_read_stays_open = { action = "secretsmanager:GetSecretValue", resource = "arn:aws:secretsmanager:eu-west-1:333333333333:secret:zuz/prod/db-app-password-AbCdEf", denied = false }
    backup_copy_stays_open         = { action = "backup:StartCopyJob", resource = "arn:aws:backup:eu-west-1:333333333333:backup-vault:zuz-prod", denied = false }
  }

  guard_probes = {
    # Deliberately not denied: iam:PermissionsBoundary is not a condition key of iam:UpdateAssumeRolePolicy, so a conditioned deny there would
    # deny every call. DenyGuardedRoles and the pipeline guard's PipelineRoles name the roles that must not be retrusted instead.
    update_assume_role_policy_is_deliberately_not_conditioned = { action = "iam:UpdateAssumeRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = false }
    create_role_unbounded                                     = { action = "iam:CreateRole", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true }
    create_role_other_boundary                                = { action = "iam:CreateRole", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-other"] } }
    create_role_bounded_allowed                               = { action = "iam:CreateRole", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = false, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-boundary"] } }
    put_role_policy_unbounded                                 = { action = "iam:PutRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true }
    put_role_policy_other_boundary                            = { action = "iam:PutRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-other"] } }
    put_role_policy_bounded_allowed                           = { action = "iam:PutRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = false, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-boundary"] } }
    attach_role_policy_unbounded                              = { action = "iam:AttachRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true }
    attach_role_policy_bounded_allowed                        = { action = "iam:AttachRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = false, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-boundary"] } }
    detach_role_policy_unbounded                              = { action = "iam:DetachRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true }
    delete_role_policy_unbounded                              = { action = "iam:DeleteRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true }
    put_boundary_other_boundary                               = { action = "iam:PutRolePermissionsBoundary", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-other"] } }
    put_boundary_bounded_allowed                              = { action = "iam:PutRolePermissionsBoundary", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = false, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-boundary"] } }
    delete_boundary_of_bounded_role                           = { action = "iam:DeleteRolePermissionsBoundary", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-boundary"] } }
    delete_boundary_of_role_without_one                       = { action = "iam:DeleteRolePermissionsBoundary", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true }
    # T-1401: the exemption of the two service roles is a NotResource, so a role outside zuz-* needs the boundary too (zuz-deploy is allowed to
    # change none of them anyway; this adds no refusal in practice, and the probe pins the reading of the statement).
    create_role_outside_zuz_needs_the_boundary_too           = { action = "iam:CreateRole", resource = "arn:aws:iam::333333333333:role/OrganizationAccountAccessRole", denied = true }
    create_role_service_role_bounded_allowed                 = { action = "iam:CreateRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = false, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary"] } }
    create_role_service_role_unbounded                       = { action = "iam:CreateRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = true }
    create_role_service_role_other_boundary                  = { action = "iam:CreateRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-rds-monitoring", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-boundary"] } }
    create_role_other_boundary_the_service_roles             = { action = "iam:CreateRole", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary"] } }
    put_role_policy_on_service_role_with_the_deploy_boundary = { action = "iam:PutRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-boundary"] } }
    # DenyServiceRoleChanges alone refuses these: the role carries the right boundary (or the action has no boundary key).
    service_role_retrust_backup               = { action = "iam:UpdateAssumeRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = true }
    service_role_retrust_monitoring           = { action = "iam:UpdateAssumeRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-prod-rds-monitoring", denied = true }
    service_role_put_policy_bounded           = { action = "iam:PutRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary"] } }
    service_role_attach_bounded               = { action = "iam:AttachRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary"] } }
    service_role_detach_bounded               = { action = "iam:DetachRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-prod-rds-monitoring", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary"] } }
    service_role_delete_policy_bounded        = { action = "iam:DeleteRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary"] } }
    service_role_put_boundary_bounded         = { action = "iam:PutRolePermissionsBoundary", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary"] } }
    service_role_tag                          = { action = "iam:TagRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-rds-monitoring", denied = true }
    service_role_delete_backup                = { action = "iam:DeleteRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = true }
    service_role_delete_monitoring            = { action = "iam:DeleteRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-rds-monitoring", denied = true }
    service_role_untag                        = { action = "iam:UntagRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = true }
    service_role_read_stays_open              = { action = "iam:GetRole", resource = "arn:aws:iam::333333333333:role/zuz-prod-backup", denied = false }
    service_boundary_new_version              = { action = "iam:CreatePolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary", denied = true }
    service_boundary_set_default              = { action = "iam:SetDefaultPolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary", denied = true }
    service_boundary_delete                   = { action = "iam:DeletePolicy", resource = "arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary", denied = true }
    service_boundary_tag                      = { action = "iam:TagPolicy", resource = "arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary", denied = true }
    service_boundary_read_stays_open          = { action = "iam:GetPolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary", denied = false }
    create_role_service_linked_not_judged     = { action = "iam:CreateServiceLinkedRole", resource = "arn:aws:iam::333333333333:role/aws-service-role/ecs.amazonaws.com/AWSServiceRoleForECS", denied = false }
    get_role_stays_open                       = { action = "iam:GetRole", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = false }
    policy_boundary_new_version               = { action = "iam:CreatePolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-boundary", denied = true }
    policy_boundary_set_default               = { action = "iam:SetDefaultPolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-boundary", denied = true }
    policy_boundary_delete                    = { action = "iam:DeletePolicy", resource = "arn:aws:iam::333333333333:policy/zuz-prod-boundary", denied = true }
    policy_boundary_delete_version            = { action = "iam:DeletePolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-boundary", denied = true }
    policy_guard_new_version                  = { action = "iam:CreatePolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-boundary-guard", denied = true }
    policy_guard_delete                       = { action = "iam:DeletePolicy", resource = "arn:aws:iam::333333333333:policy/zuz-prod-boundary-guard", denied = true }
    policy_boundary_read_stays_open           = { action = "iam:GetPolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-boundary", denied = false }
    pipeline_boundary_new_version             = { action = "iam:CreatePolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary", denied = true }
    pipeline_boundary_set_default             = { action = "iam:SetDefaultPolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary", denied = true }
    pipeline_boundary_delete                  = { action = "iam:DeletePolicy", resource = "arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary", denied = true }
    pipeline_boundary_delete_version          = { action = "iam:DeletePolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary", denied = true }
    pipeline_boundary_tag                     = { action = "iam:TagPolicy", resource = "arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary", denied = true }
    pipeline_boundary_read_stays_open         = { action = "iam:GetPolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary", denied = false }
    create_role_other_boundary_the_pipelines  = { action = "iam:CreateRole", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary"] } }
    put_boundary_other_boundary_the_pipelines = { action = "iam:PutRolePermissionsBoundary", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary"] } }
    policy_other_new_version_not_judged       = { action = "iam:CreatePolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-tag-fence", denied = false }
  }
  account_id                 = "333333333333"
  shared_account_id          = "222222222222"
  hosted_zone_id             = "Z0000000000000000000"
  ecr_registry               = "222222222222.dkr.ecr.eu-west-1.amazonaws.com"
  image_tag                  = "abc1234"
  image_digests              = { api = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", worker = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", admin = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd", migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }
  locked_backup_vault_arn    = "arn:aws:backup:eu-central-1:222222222222:backup-vault:zuz-locked"
  temporal_address           = "temporal.zuz.internal:7233"
  temporal_namespace         = "zuz"
  webhook_provider_cidrs     = ["198.51.100.0/24"]
  admin_oidc_issuer          = "https://identitycenter.example/oidc"
  admin_oidc_client_id       = "zuz-admin"
  admin_oidc_jwks_url        = "https://identitycenter.example/oidc/keys"
  pager_endpoint             = "https://events.pager.example/integration/test/enqueue"
  markets                    = ["il", "us"]
  break_glass_principal_arns = ["arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_ZuzAdmin_0123456789abcdef"]
}

run "prod_certificate_database_group_and_boundary_policies" {
  command = apply

  module {
    source = "./envs/prod"
  }

  plan_options {
    target = [aws_acm_certificate.this, module.rds.aws_security_group.this, aws_iam_policy.deploy_boundary, aws_iam_policy.deploy_boundary_guard, aws_iam_policy.pipeline_boundary, aws_iam_policy.service_role_boundary]
  }
}

# ---- the boundary -----------------------------------------------------------------------------------------------------------

run "the_boundary_is_a_ceiling_with_denies" {
  command = plan

  module {
    source = "./envs/prod"
  }

  assert {
    condition     = aws_iam_policy.deploy_boundary.name == "zuz-prod-boundary" && aws_iam_policy.deploy_boundary.policy == data.aws_iam_policy_document.deploy_boundary.json
    error_message = "the boundary is the managed policy zuz-prod-boundary, carrying the document asserted below"
  }

  assert {
    condition     = output.deploy_boundary_arn == "arn:aws:iam::333333333333:policy/zuz-prod-boundary" && output.deploy_boundary_arn == aws_iam_policy.deploy_boundary.arn
    error_message = "deploy_boundary_arn is the boundary's ARN"
  }

  assert {
    condition = length([for s in data.aws_iam_policy_document.deploy_boundary.statement : s if s.effect == "Allow"]) == 1 && alltrue([
      for s in data.aws_iam_policy_document.deploy_boundary.statement :
      toset(s.actions) == toset(["*"]) && toset(s.resources) == toset(["*"]) && length(s.condition) == 0 && s.not_actions == null && s.not_resources == null
      if s.effect == "Allow"
    ])
    error_message = "the boundary has exactly one Allow, of * on * without a condition: a ceiling that grants nothing by itself"
  }

  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.deploy_boundary.statement : contains(["Allow", "Deny"], s.effect) && (length(s.condition) == 0 || contains(["GuardAndApproverPolicyDetach", "ArtifactKey"], s.sid))
    ]) && toset([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.sid]) == toset(concat(["Ceiling", "DenyIamWrites", "DenyDeployRoles", "DenyBreakGlassAlarm"], ["PipelineControl", "BuildProjects", "PipelineRoles", "GuardAndApproverPolicyDetach", "GuardAndApproverPolicyVersions", "ApproverGroupMembership", "PipelineParameters", "ArtifactBucket", "ArtifactKey", "ArtifactKeyAlias", "GitHubTokenSecret", "AdministrationRoles", "SourceConnection"]))
    error_message = "the boundary holds Ceiling, DenyIamWrites, DenyDeployRoles, DenyBreakGlassAlarm and the pipeline guard's statements, and no legacy, tag or send fence statement (those come with the follow-up card)"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_boundary.statement : s if s.sid == "DenyIamWrites"
      ]).effect == "Deny" && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary.statement : s.actions if s.sid == "DenyIamWrites"
      ])) == toset([
      "iam:Create*", "iam:Delete*", "iam:Put*", "iam:Attach*", "iam:Detach*", "iam:Update*", "iam:Add*", "iam:Remove*", "iam:Set*",
      "iam:Tag*", "iam:Untag*", "iam:Upload*", "iam:Change*", "iam:Reset*", "iam:Enable*", "iam:Deactivate*", "iam:Resync*",
      ]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary.statement : s.resources if s.sid == "DenyIamWrites"
    ])) == toset(["*"])
    error_message = "a bounded role may make no IAM write anywhere, so it cannot widen itself or another role"
  }

  assert {
    condition = alltrue([
      for a in ["iam:PassRole", "iam:GetRole", "iam:ListRoles", "iam:GetPolicy", "iam:SimulatePrincipalPolicy"] : alltrue([
        for p in one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.actions if s.sid == "DenyIamWrites"]) :
        !can(regex("^${replace(p, "*", ".*")}$", a))
      ])
    ])
    error_message = "the IAM write deny leaves iam:PassRole and IAM reads alone (the backup role's restore policy passes roles)"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_boundary.statement : s if s.sid == "DenyDeployRoles"
      ]).effect == "Deny" && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary.statement : s.actions if s.sid == "DenyDeployRoles"
        ])) == toset(["iam:PassRole", "sts:AssumeRole", "sts:TagSession"]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary.statement : s.resources if s.sid == "DenyDeployRoles"
    ])) == toset(["arn:aws:iam::333333333333:role/zuz-deploy", "arn:aws:iam::333333333333:role/zuz-break-glass"])
    error_message = "a bounded role may neither pass nor assume zuz-deploy or zuz-break-glass"
  }

  # guard.sh's guarded_roles=(...) is the one list of the two names (as T-1326's test uses it).
  assert {
    condition = toset(one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.resources if s.sid == "DenyDeployRoles"])) == toset([
      for n in split(" ", regex("guarded_roles=\\(([^)]*)\\)", file("modules/prod-pipeline/scripts/guard.sh"))[0]) : "arn:aws:iam::333333333333:role/${n}"
    ])
    error_message = "the boundary's DenyDeployRoles names exactly guard.sh's two guarded roles"
  }

  # The pipeline guard's statements in the boundary are those of zuz-prod-pipeline-guard, the inline policy on zuz-deploy (one local), and
  # DenyBreakGlassAlarm is zuz-iam-scope's (two locals): compared statement by statement so a copy cannot drift.
  assert {
    condition = alltrue([
      for g in jsondecode(aws_iam_role_policy.deploy_pipeline_guard.policy).Statement : (
        toset(flatten([one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.actions if s.sid == g.Sid])])) == toset(flatten([g.Action])) &&
        toset(flatten([one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.resources if s.sid == g.Sid])])) == toset(flatten([g.Resource])) &&
        one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.effect if s.sid == g.Sid]) == g.Effect
      )
    ]) && length(jsondecode(aws_iam_role_policy.deploy_pipeline_guard.policy).Statement) == 13
    error_message = "every statement of zuz-prod-pipeline-guard is in the boundary with the same actions, resources and effect (13 statements)"
  }

  assert {
    condition = alltrue([
      for a in ["actions", "resources"] : toset(one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s[a] if s.sid == "DenyBreakGlassAlarm"])) == toset(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s[a] if s.sid == "DenyBreakGlassAlarm"]))
    ]) && toset(one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.actions if s.sid == "DenyBreakGlassAlarm"])) == toset(["events:DeleteRule", "events:DisableRule", "events:PutRule", "events:RemoveTargets", "events:PutTargets"])
    error_message = "the boundary's DenyBreakGlassAlarm is zuz-iam-scope's: the same actions and the break-glass and access-role rules"
  }

  # IAM counts a managed policy's characters without white space; this is the document the plan renders, statement by statement.
  assert {
    condition = length(replace(jsonencode({
      Version = "2012-10-17"
      Statement = [for s in data.aws_iam_policy_document.deploy_boundary.statement : merge(
        { Sid = s.sid, Effect = s.effect, Action = tolist(s.actions), Resource = tolist(s.resources) },
        length(s.condition) == 0 ? {} : { Condition = { for c in s.condition : c.test => { (c.variable) = tolist(c.values) } } },
      )]
    }), "/\\s/", "")) <= 6144 - 400
    error_message = "zuz-prod-boundary stays under IAM's 6,144-character limit with 400 to spare, measured ${length(replace(jsonencode(output.deploy_boundary_statements), "/\\s/", ""))} as the output writes it (it holds the pipeline guard's and the alarm's denies as well)"
  }

  assert {
    condition     = length(output.deploy_boundary_statements) == 4 + 13
    error_message = "the boundary exposes its 17 statements for the probes"
  }
}

# ---- the pipeline's boundary (T-1315) ---------------------------------------------------------------------------------------------
# zuz-prod-boundary cannot bound the zuz-prod-pipeline-* roles: its pipeline guard denies what they do. They get zuz-prod-pipeline-boundary:
# the same ceiling and IAM-escalation denies (the same two locals), and neither the pipeline guard nor the break-glass alarm deny.

run "the_pipeline_boundary_is_the_ceiling_and_the_iam_denies_without_the_pipeline_guard" {
  command = plan

  module {
    source = "./envs/prod"
  }

  assert {
    condition     = aws_iam_policy.pipeline_boundary.name == "zuz-prod-pipeline-boundary" && aws_iam_policy.pipeline_boundary.policy == data.aws_iam_policy_document.pipeline_boundary.json && output.pipeline_boundary_arn == "arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary"
    error_message = "the pipeline boundary is the managed policy zuz-prod-pipeline-boundary, carrying the document asserted below, and its ARN is an output"
  }

  assert {
    condition     = toset([for s in data.aws_iam_policy_document.pipeline_boundary.statement : s.sid]) == toset(["Ceiling", "DenyIamWrites", "DenyDeployRoles"]) && length(data.aws_iam_policy_document.pipeline_boundary.statement) == 3
    error_message = "exactly Ceiling, DenyIamWrites and DenyDeployRoles: no pipeline guard statement, no break-glass alarm statement, no fence"
  }

  assert {
    condition = length([for s in data.aws_iam_policy_document.pipeline_boundary.statement : s if s.effect == "Allow"]) == 1 && alltrue([
      for s in data.aws_iam_policy_document.pipeline_boundary.statement :
      toset(s.actions) == toset(["*"]) && toset(s.resources) == toset(["*"]) && length(s.condition) == 0 && s.not_actions == null && s.not_resources == null
      if s.effect == "Allow"
    ]) && alltrue([for s in data.aws_iam_policy_document.pipeline_boundary.statement : length(s.condition) == 0])
    error_message = "one Allow of * on *, no conditions: a ceiling that grants nothing"
  }

  # The IAM denies are zuz-prod-boundary's own (one local): compared statement by statement, and the action list is written once in main.tf.
  assert {
    condition = alltrue([
      for sid in ["DenyIamWrites", "DenyDeployRoles"] : alltrue([
        for a in ["effect", "actions", "resources"] :
        jsonencode(one([for s in data.aws_iam_policy_document.pipeline_boundary.statement : s[a] if s.sid == sid])) == jsonencode(one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s[a] if s.sid == sid]))
      ])
    ]) && length(regexall("iam:Create\\*", file("envs/prod/main.tf"))) == 1
    error_message = "the pipeline boundary's DenyIamWrites and DenyDeployRoles equal zuz-prod-boundary's (shared locals, the text is written once)"
  }

  assert {
    condition = length(replace(jsonencode({
      Version   = "2012-10-17"
      Statement = [for s in data.aws_iam_policy_document.pipeline_boundary.statement : { Sid = s.sid, Effect = s.effect, Action = tolist(s.actions), Resource = tolist(s.resources) }]
    }), "/\\s/", "")) <= 6144 - 4000
    error_message = "the pipeline boundary is small (IAM's limit is 6,144 characters)"
  }

  # zuz-deploy cannot edit it: the guard policy names it, and guard.sh refuses a plan that changes it.
  assert {
    condition     = contains(local.boundary_policy_arns, aws_iam_policy.pipeline_boundary.arn) && contains(split("\n", file("modules/prod-pipeline/scripts/guard.sh")), "  aws_iam_policy.pipeline_boundary")
    error_message = "zuz-prod-pipeline-boundary is in zuz-prod-boundary-guard's policy list and in guard.sh's guarded list"
  }

  assert {
    condition     = length(output.pipeline_boundary_statements) == 3
    error_message = "the pipeline boundary exposes its three statements for the probes"
  }
}

# The four roles' grants (module output role_grants), planned with the module's own variables and the names this file's mock gives it.
run "pipeline_role_grants" {
  command = plan

  module {
    source = "./modules/prod-pipeline"
  }

  variables {
    shared_region                  = "us-east-1"
    shared_account_id              = "222222222222"
    artifact_bucket_arn            = "arn:aws:s3:::zuz-prod-pipeline-artifacts-333333333333"
    artifact_kms_key_arn           = "arn:aws:kms:il-central-1:333333333333:key/00000000-0000-0000-0000-000000000001"
    terraform_vars_parameter_arn   = "arn:aws:ssm:il-central-1:333333333333:parameter/zuz/prod/pipeline/terraform-vars"
    pager_endpoint_parameter_arn   = "arn:aws:ssm:il-central-1:333333333333:parameter/zuz/prod/pipeline/pager-endpoint"
    github_token_secret_arn        = "arn:aws:secretsmanager:il-central-1:333333333333:secret:zuz/prod/pipeline/github-read-token-AbCdEf"
    codeconnections_connection_arn = "arn:aws:codeconnections:il-central-1:333333333333:connection/00000000-0000-0000-0000-000000000002"
    approval_topic_arn             = "arn:aws:sns:il-central-1:333333333333:zuz-prod-approvals"
    permissions_boundary_arn       = "arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary"
  }

  assert {
    condition     = toset([for g in output.role_grants : g.role]) == toset(["pipeline", "verify", "deploy", "starter"]) && length(output.role_grants) >= 20
    error_message = "the grants of all four roles are listed (including the approval topic's)"
  }
}

# Every action on every resource the four roles grant is allowed by the pipeline boundary (no Deny of it). The probes are generated from the
# rendered grants, so a new grant is judged without touching this file. Three more probes (denied) show the boundary has teeth.
run "pipeline_boundary_allows_every_grant_of_the_four_roles" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.the_pipeline_boundary_is_the_ceiling_and_the_iam_denies_without_the_pipeline_guard.pipeline_boundary_statements : {
        Sid = s.sid, Effect = s.effect, Action = s.actions, Resource = s.resources
      }]
    })
    probes = merge(
      { for p in flatten([for g in run.pipeline_role_grants.role_grants : [for a in g.actions : [for r in g.resources : { key = "${g.role}/${g.sid}/${a}/${r}", action = a, resource = r, denied = false }]]]) : p.key => p },
      {
        teeth_put_role_policy = { action = "iam:PutRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-prod-pipeline-deploy", denied = true }
        teeth_create_role     = { action = "iam:CreateRole", resource = "arn:aws:iam::333333333333:role/zuz-anything", denied = true }
        teeth_assume_deploy   = { action = "sts:AssumeRole", resource = "arn:aws:iam::333333333333:role/zuz-deploy", denied = true }
      },
    )
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "every grant is allowed by the boundary and the three IAM probes are denied (wrong: ${join(", ", output.mismatches)})"
  }

  assert {
    condition     = output.probe_count == 3 + length(distinct(flatten([for g in run.pipeline_role_grants.role_grants : [for a in g.actions : [for r in g.resources : "${g.role}/${g.sid}/${a}/${r}"]]])))
    error_message = "every grant became a probe"
  }
}

# Broken: a grant of an IAM write on one of the roles is caught (the boundary denies it).
run "pipeline_boundary_broken_a_role_granted_an_iam_write" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.the_pipeline_boundary_is_the_ceiling_and_the_iam_denies_without_the_pipeline_guard.pipeline_boundary_statements : {
        Sid = s.sid, Effect = s.effect, Action = s.actions, Resource = s.resources
      }]
    })
    probes = merge(
      { for p in flatten([for g in run.pipeline_role_grants.role_grants : [for a in g.actions : [for r in g.resources : { key = "${g.role}/${g.sid}/${a}/${r}", action = a, resource = r, denied = false }]]]) : p.key => p },
      { added_grant_iam_put_role_policy = { action = "iam:PutRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-prod-pipeline-deploy", denied = false } },
    )
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["added_grant_iam_put_role_policy"])
    error_message = "exactly the added IAM write is caught (got: ${join(", ", output.mismatches)})"
  }
}

# Broken (the card's original design): zuz-prod-boundary itself on these roles. Its pipeline guard denies starting the pipeline, running its
# builds and writing the artifact bucket, which the starter, the pipeline service role and the verify build do: the pipeline would stop.
run "pipeline_boundary_broken_zuz_prod_boundary_would_deny_the_pipelines_own_grants" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.the_boundary_is_a_ceiling_with_denies.deploy_boundary_statements : merge(
        { Sid = s.sid, Effect = s.effect, Action = s.actions, Resource = s.resources },
        length(s.conditions) == 0 ? {} : { Condition = { for c in s.conditions : c.test => { (c.variable) = c.values } } },
      ) if s.sid != "GuardAndApproverPolicyDetach"]
    })
    # The module's ARNs carry the mock region il-central-1; envs/prod's guard is written for its own region, eu-west-1.
    probes = { for p in flatten([for g in run.pipeline_role_grants.role_grants : [for a in g.actions : [for r in g.resources : { key = "${g.role}/${g.sid}/${a}/${r}", action = a, resource = replace(r, "il-central-1", "eu-west-1"), denied = false }]]]) : p.key => p }
  }

  assert {
    condition = alltrue([for k in [
      "starter/StartPipeline/codepipeline:StartPipelineExecution/arn:aws:codepipeline:il-central-1:333333333333:zuz-prod-release",
      "pipeline/Builds/codebuild:StartBuild/arn:aws:codebuild:il-central-1:333333333333:project/zuz-prod-verify",
      "pipeline/ArtifactObjects/s3:PutObject/arn:aws:s3:::zuz-prod-pipeline-artifacts-333333333333/*",
      "verify/ArtifactObjects/s3:PutObject/arn:aws:s3:::zuz-prod-pipeline-artifacts-333333333333/*",
    ] : contains(output.mismatches, k)])
    error_message = "zuz-prod-boundary would deny the starter's StartPipelineExecution, the pipeline role's StartBuild and the artifact writes (got: ${join(", ", output.mismatches)})"
  }
}

# ---- every role carries it ---------------------------------------------------------------------------------------------------

run "the_service_role_boundary_is_the_ceiling_and_the_iam_denies" {
  command = plan

  module {
    source = "./envs/prod"
  }

  assert {
    condition     = aws_iam_policy.service_role_boundary.name == "zuz-prod-service-role-boundary" && aws_iam_policy.service_role_boundary.policy == data.aws_iam_policy_document.service_role_boundary.json && output.service_role_boundary_arn == "arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary"
    error_message = "the service-role boundary is the managed policy zuz-prod-service-role-boundary, carrying the document asserted below, and its ARN is an output"
  }

  assert {
    condition     = toset([for s in data.aws_iam_policy_document.service_role_boundary.statement : s.sid]) == toset(concat(["Ceiling", "DenyIamWrites", "DenyDeployRoles", "DenyBreakGlassAlarm"], [for s in local.pipeline_guard_statements : s.Sid])) && length(data.aws_iam_policy_document.service_role_boundary.statement) == 4 + length(local.pipeline_guard_statements)
    error_message = "exactly Ceiling, DenyIamWrites, DenyDeployRoles, DenyBreakGlassAlarm and the pipeline guard's statements: no allow-list, no fence, nothing the service roles need is refused"
  }

  assert {
    condition = length([for s in data.aws_iam_policy_document.service_role_boundary.statement : s if s.effect == "Allow"]) == 1 && alltrue([
      for s in data.aws_iam_policy_document.service_role_boundary.statement :
      toset(s.actions) == toset(["*"]) && toset(s.resources) == toset(["*"]) && length(s.condition) == 0 && s.not_actions == null && s.not_resources == null
      if s.effect == "Allow"
    ])
    error_message = "one Allow of * on *, no conditions: a ceiling that grants nothing"
  }

  # The IAM denies are zuz-prod-boundary's and the pipeline boundary's own (one local each).
  assert {
    condition = alltrue([
      for sid in ["DenyIamWrites", "DenyDeployRoles"] : alltrue([
        for a in ["effect", "actions", "resources"] :
        jsonencode(one([for s in data.aws_iam_policy_document.service_role_boundary.statement : s[a] if s.sid == sid])) == jsonencode(one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s[a] if s.sid == sid])) &&
        jsonencode(one([for s in data.aws_iam_policy_document.service_role_boundary.statement : s[a] if s.sid == sid])) == jsonencode(one([for s in data.aws_iam_policy_document.pipeline_boundary.statement : s[a] if s.sid == sid]))
      ])
    ]) && length(regexall("iam:Create\\*", file("envs/prod/main.tf"))) == 1
    error_message = "the service-role boundary's DenyIamWrites and DenyDeployRoles equal zuz-prod-boundary's and the pipeline boundary's (shared locals, the text is written once)"
  }

  # T-1405 review: zuz-prod-backup had the alarm and pipeline-guard denies under T-1314; AWS Backup's managed restore policy is broad, so the
  # service-role boundary keeps them, the very same statements (the same locals) as zuz-prod-boundary renders.
  assert {
    condition = alltrue([
      for sid in concat(["DenyBreakGlassAlarm"], [for s in local.pipeline_guard_statements : s.Sid]) : alltrue([
        for a in ["effect", "actions", "resources", "condition"] :
        jsonencode([for s in data.aws_iam_policy_document.service_role_boundary.statement : s[a] if s.sid == sid]) == jsonencode([for s in data.aws_iam_policy_document.deploy_boundary.statement : s[a] if s.sid == sid])
      ])
    ])
    error_message = "the service-role boundary's DenyBreakGlassAlarm and pipeline-guard statements equal zuz-prod-boundary's (shared locals)"
  }

  assert {
    condition = length(replace(jsonencode({
      Version = "2012-10-17"
      Statement = [for s in data.aws_iam_policy_document.service_role_boundary.statement : merge(
        { Sid = s.sid, Effect = s.effect, Action = tolist(s.actions), Resource = tolist(s.resources) },
        length(s.condition) == 0 ? {} : { Condition = { for c in s.condition : c.test => { (c.variable) = tolist(c.values) } } },
      )]
    }), "/\\s/", "")) <= 6144
    error_message = "the service-role boundary fits the 6,144-character managed-policy cap (rendered without white space)"
  }

  assert {
    condition     = contains(local.boundary_policy_arns, aws_iam_policy.service_role_boundary.arn) && contains(split("\n", file("modules/prod-pipeline/scripts/guard.sh")), "  aws_iam_policy.service_role_boundary") && length(local.boundary_policy_arns) == 4
    error_message = "zuz-prod-service-role-boundary is in zuz-prod-boundary-guard's policy list (boundary_policy_arns) and in guard.sh's guarded list"
  }

  assert {
    condition     = length(output.service_role_boundary_statements) == 4 + length(local.pipeline_guard_statements)
    error_message = "the service-role boundary exposes its statements for the probes"
  }
}

# The service roles' probes pass under their boundary.
run "service_role_boundary_allows_what_backup_and_monitoring_do" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling = true
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.the_service_role_boundary_is_the_ceiling_and_the_iam_denies.service_role_boundary_statements : merge(
        { Sid = s.sid, Effect = s.effect, Action = s.actions, Resource = s.resources },
        length(s.conditions) == 0 ? {} : { Condition = { for c in s.conditions : c.test => { (c.variable) = c.values } } },
      ) if s.sid != "GuardAndApproverPolicyDetach"]
    })
    # What backup and monitoring do, plus the pipeline and alarm probes (denied) and the runtime stay-open probes of zuz-prod-boundary's set.
    probes = merge(var.service_probes, var.service_guard_probes)
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "every backup and monitoring probe is allowed; the IAM, pipeline-guard and alarm probes are denied (wrong: ${join(", ", output.mismatches)})"
  }

  assert {
    condition     = output.probe_count == length(var.service_probes) + length(var.service_guard_probes)
    error_message = "the service probe set and the guard probe set are the ones this file lists"
  }
}

# Broken: a service-role boundary without the pipeline guard and the alarm deny lets a backup job's role touch the pipeline and the alarm.
run "service_role_boundary_broken_without_the_pipeline_guard" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling = true
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.the_service_role_boundary_is_the_ceiling_and_the_iam_denies.service_role_boundary_statements : {
        Sid = s.sid, Effect = s.effect, Action = s.actions, Resource = s.resources
      } if contains(["Ceiling", "DenyIamWrites", "DenyDeployRoles"], s.sid)]
    })
    probes = merge(var.service_probes, var.service_guard_probes)
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(sort([for k, p in var.service_guard_probes : k if p.denied && !startswith(k, "iam_") && k != "assume_break_glass"]))
    error_message = "exactly the pipeline guard's and the alarm's probes are let through (got: ${join(", ", output.mismatches)})"
  }
}

# Broken: the pipeline guard without the alarm deny lets it through the alarm rules alone.
run "service_role_boundary_broken_without_the_break_glass_alarm" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling = true
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.the_service_role_boundary_is_the_ceiling_and_the_iam_denies.service_role_boundary_statements : merge(
        { Sid = s.sid, Effect = s.effect, Action = s.actions, Resource = s.resources },
        length(s.conditions) == 0 ? {} : { Condition = { for c in s.conditions : c.test => { (c.variable) = c.values } } },
      ) if s.sid != "DenyBreakGlassAlarm" && s.sid != "GuardAndApproverPolicyDetach"]
    })
    probes = merge(var.service_probes, var.service_guard_probes)
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["alarm_rule_delete", "alarm_rule_retarget"])
    error_message = "exactly the alarm probes are let through (got: ${join(", ", output.mismatches)})"
  }
}

run "every_prod_role_but_the_guarded_two_is_bounded" {
  command = plan

  module {
    source = "./envs/prod"
  }

  assert {
    condition = alltrue(flatten([
      for m in concat(
        [module.network, module.migrate, module.admin, module.console],
        values(module.api), values(module.jit), values(module.worker),
      ) : [for b in values(m.iam_role_permissions_boundaries) : b == aws_iam_policy.deploy_boundary.arn]
    ]))
    error_message = "every module role but RDS monitoring (ecs-service execution and task, migrate execution, flow logs) carries zuz-prod-boundary"
  }

  assert {
    condition     = module.rds.iam_role_permissions_boundaries == { monitoring = aws_iam_policy.service_role_boundary.arn } && aws_iam_policy.service_role_boundary.arn != aws_iam_policy.deploy_boundary.arn
    error_message = "the RDS Enhanced Monitoring role carries zuz-prod-service-role-boundary (it writes the account-wide RDSOSMetrics log group, outside zuz-prod-boundary's log fence), and no other"
  }

  assert {
    condition = length(flatten([
      for m in concat(
        [module.network, module.rds, module.migrate, module.admin, module.console],
        values(module.api), values(module.jit), values(module.worker),
      ) : keys(m.iam_role_permissions_boundaries)
    ])) == 3 + 2 * 2 + 3 * 2 * 2
    error_message = "the assertion covers every module role: flow, monitoring, migrate execution, and two per service (two markets)"
  }

  assert {
    condition     = aws_iam_role.backup.name == "zuz-prod-backup" && aws_iam_role.backup.permissions_boundary == aws_iam_policy.service_role_boundary.arn
    error_message = "the backup role carries zuz-prod-service-role-boundary, not zuz-prod-boundary (AWS Backup uses ec2, dynamodb, rds and the awsbackup:* names, which the allow-list and fences refuse)"
  }

  assert {
    condition     = aws_iam_role.deploy.permissions_boundary == null && aws_iam_role.break_glass[0].permissions_boundary == null && aws_iam_role.break_glass[0].name == "zuz-break-glass"
    error_message = "zuz-deploy and zuz-break-glass carry no boundary: the explicit denies guard them, an operator changes them, and break-glass is administration by design (T-1297)"
  }

  # The two roles the guard policy names are the real ones: the backup role's name, and RDS monitoring's (modules/rds names it from var.name).
  assert {
    condition     = local.service_role_arns == ["arn:aws:iam::333333333333:role/${aws_iam_role.backup.name}", "arn:aws:iam::333333333333:role/zuz-prod-rds-monitoring"] && length(regexall("name\\s+= \"\\$\\{var.name\\}-rds-monitoring\"", file("modules/rds/main.tf"))) == 1 && length(regexall("(?m)^module \"rds\" \\{[^\n]*\n(?:(?:  [^\n]*)?\n)*?  name\\s+= local.name", file("envs/prod/main.tf"))) == 1
    error_message = "local.service_role_arns names zuz-prod-backup and zuz-prod-rds-monitoring (modules/rds: $${var.name}-rds-monitoring, called with name = local.name)"
  }

  # A role added to this root without a decision about the boundary would be unbounded: the root creates exactly these three of its own.
  assert {
    condition     = aws_iam_role.deploy.name == "zuz-deploy" && length(regexall("(?m)^resource \"aws_iam_role\" \"", file("envs/prod/main.tf"))) == 3 && length(regexall("(?m)^resource \"aws_iam_role\" \"(backup|deploy|break_glass)\" ", file("envs/prod/main.tf"))) == 3
    error_message = "envs/prod/main.tf creates exactly three roles itself (backup, deploy, break_glass); a new one needs a boundary decision here"
  }

  # Every call of a module that creates roles names the boundary (a call without it fails here, whatever the module's default); rds names the
  # service-role boundary, the others zuz-prod-boundary.
  assert {
    condition = aws_iam_role.deploy.name == "zuz-deploy" && length(regexall("(?s)\nmodule \"rds\" \\{[^\n]*\n(?:(?:  [^\n]*)?\n)*?  permissions_boundary_arn\\s+= aws_iam_policy.service_role_boundary.arn", file("envs/prod/main.tf"))) == 1 && alltrue([
      for name in ["network", "migrate", "api", "jit", "worker", "admin", "console"] :
      length(regexall("(?s)\nmodule \"${name}\" \\{[^\n]*\n(?:(?:  [^\n]*)?\n)*?  permissions_boundary_arn\\s+= aws_iam_policy.deploy_boundary.arn", file("envs/prod/main.tf"))) == 1
    ])
    error_message = "every module call that creates roles sets permissions_boundary_arn: rds to aws_iam_policy.service_role_boundary.arn; network, migrate, api, jit, worker, admin and console to aws_iam_policy.deploy_boundary.arn"
  }
}

# ---- zuz-deploy ---------------------------------------------------------------------------------------------------------------

run "zuz_deploy_cannot_create_an_unbounded_role_or_change_the_boundary" {
  command = plan

  module {
    source = "./envs/prod"
  }

  assert {
    condition     = aws_iam_policy.deploy_boundary_guard.name == "zuz-prod-boundary-guard" && aws_iam_policy.deploy_boundary_guard.policy == data.aws_iam_policy_document.deploy_boundary_guard.json && aws_iam_role_policy_attachment.deploy_boundary_guard.role == "zuz-deploy" && aws_iam_role_policy_attachment.deploy_boundary_guard.policy_arn == aws_iam_policy.deploy_boundary_guard.arn
    error_message = "zuz-deploy carries the managed policy zuz-prod-boundary-guard"
  }

  assert {
    condition = toset([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.sid]) == toset([
      "DenyUnboundedRoles", "DenyUnboundedServiceRoles", "DenyServiceRoleChanges", "DenyBoundaryRemoval", "DenyBoundaryPolicies", "ReadBoundaryPolicies",
    ])
    error_message = "the guard policy holds exactly DenyUnboundedRoles, DenyUnboundedServiceRoles, DenyServiceRoleChanges, DenyBoundaryRemoval, DenyBoundaryPolicies and ReadBoundaryPolicies"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s if s.sid == "DenyUnboundedRoles"
      ]).effect == "Deny" && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.actions if s.sid == "DenyUnboundedRoles"
      ])) == toset([
      "iam:CreateRole", "iam:PutRolePolicy", "iam:DeleteRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy", "iam:PutRolePermissionsBoundary",
      ]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.not_resources if s.sid == "DenyUnboundedRoles"
        ])) == toset(["arn:aws:iam::333333333333:role/zuz-prod-backup", "arn:aws:iam::333333333333:role/zuz-prod-rds-monitoring"]) && try(length(one([
          for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.resources if s.sid == "DenyUnboundedRoles"
    ])), 0) == 0
    error_message = "DenyUnboundedRoles covers creating a role, changing its policies and setting its boundary, on every role but the two service roles (NotResource)"
  }

  # The two service roles: the same six actions, their boundary required (zuz-prod-service-role-boundary), and no change of trust, policy, boundary or tags.
  assert {
    condition = toset(one([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.actions if s.sid == "DenyUnboundedServiceRoles"])) == toset(one([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.actions if s.sid == "DenyUnboundedRoles"])) && toset(one([
      for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.resources if s.sid == "DenyUnboundedServiceRoles"
      ])) == toset(local.service_role_arns) && alltrue([
      for c in one([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.condition if s.sid == "DenyUnboundedServiceRoles"]) :
      c.test == "StringNotEquals" && c.variable == "iam:PermissionsBoundary" && toset(c.values) == toset([aws_iam_policy.service_role_boundary.arn])
    ]) && length(one([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.condition if s.sid == "DenyUnboundedServiceRoles"])) == 1
    error_message = "DenyUnboundedServiceRoles: the two service roles need exactly zuz-prod-service-role-boundary (and zuz-prod-boundary is refused on them, the service-role boundary refused on every other role)"
  }

  assert {
    condition = one([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.effect if s.sid == "DenyServiceRoleChanges"]) == "Deny" && toset(one([
      for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.actions if s.sid == "DenyServiceRoleChanges"
      ])) == toset([
      "iam:UpdateAssumeRolePolicy", "iam:PutRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy", "iam:DeleteRolePolicy",
      "iam:PutRolePermissionsBoundary", "iam:TagRole", "iam:UntagRole", "iam:DeleteRole",
      ]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.resources if s.sid == "DenyServiceRoleChanges"
    ])) == toset(local.service_role_arns) && length(one([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.condition if s.sid == "DenyServiceRoleChanges"])) == 0
    error_message = "DenyServiceRoleChanges: no re-trust, policy, boundary or tag change on the two service roles, unconditionally"
  }

  assert {
    condition = length(one([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.condition if s.sid == "DenyUnboundedRoles"])) == 1 && alltrue([
      for c in one([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.condition if s.sid == "DenyUnboundedRoles"]) :
      c.test == "StringNotEquals" && c.variable == "iam:PermissionsBoundary" && toset(c.values) == toset([aws_iam_policy.deploy_boundary.arn])
    ])
    error_message = "DenyUnboundedRoles applies unless iam:PermissionsBoundary is exactly zuz-prod-boundary (a role without one lacks the key, so it applies)"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s if s.sid == "DenyBoundaryRemoval"
      ]).effect == "Deny" && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.actions if s.sid == "DenyBoundaryRemoval"
        ])) == toset(["iam:DeleteRolePermissionsBoundary"]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.resources if s.sid == "DenyBoundaryRemoval"
        ])) == toset(["arn:aws:iam::333333333333:role/zuz-*"]) && length(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.condition if s.sid == "DenyBoundaryRemoval"
    ])) == 0
    error_message = "DenyBoundaryRemoval: no zuz-* role may lose its boundary"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s if s.sid == "DenyBoundaryPolicies"
      ]).effect == "Deny" && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.actions if s.sid == "DenyBoundaryPolicies"
      ])) == toset([
      "iam:CreatePolicyVersion", "iam:DeletePolicy", "iam:DeletePolicyVersion", "iam:SetDefaultPolicyVersion", "iam:TagPolicy", "iam:UntagPolicy",
      ]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.resources if s.sid == "DenyBoundaryPolicies"
    ])) == toset(["arn:aws:iam::333333333333:policy/zuz-prod-boundary", "arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary", "arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary", "arn:aws:iam::333333333333:policy/zuz-prod-boundary-guard"])
    error_message = "DenyBoundaryPolicies: zuz-deploy may not change or delete any of the three boundaries (T-1315 adds the pipeline's, T-1401 the service roles') or this guard policy"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s if s.sid == "ReadBoundaryPolicies"
      ]).effect == "Allow" && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.actions if s.sid == "ReadBoundaryPolicies"
        ])) == toset(["iam:GetPolicy", "iam:GetPolicyVersion", "iam:ListPolicyVersions", "iam:ListPolicyTags"]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.resources if s.sid == "ReadBoundaryPolicies"
    ])) == toset(["arn:aws:iam::333333333333:policy/zuz-prod-boundary", "arn:aws:iam::333333333333:policy/zuz-prod-pipeline-boundary", "arn:aws:iam::333333333333:policy/zuz-prod-service-role-boundary", "arn:aws:iam::333333333333:policy/zuz-prod-boundary-guard"])
    error_message = "ReadBoundaryPolicies lets the refresh read the four policies, and only them"
  }

  assert {
    condition = length([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s if s.effect == "Allow"]) == 1 && alltrue([
      for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.sid == "ReadBoundaryPolicies" && alltrue([for a in s.actions : startswith(a, "iam:Get") || startswith(a, "iam:List")]) if s.effect == "Allow"
    ])
    error_message = "ReadBoundaryPolicies is the only Allow of the guard policy, and it grants only iam:Get* and iam:List* actions"
  }

  # iam:UpdateAssumeRolePolicy is deliberately not under DenyUnboundedRoles (see the comment in main.tf and the probe). Every zuz-* role that
  # carries no boundary is covered by name instead: zuz-deploy and zuz-break-glass by DenyGuardedRoles (this root), zuz-prod-pipeline* by the
  # pipeline guard's PipelineRoles (envs/prod-pipeline's roles, T-1315 bounds them).
  assert {
    condition = !contains(one([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.actions if s.sid == "DenyUnboundedRoles"]), "iam:UpdateAssumeRolePolicy") && alltrue([
      for r in [aws_iam_role.deploy.name, aws_iam_role.break_glass[0].name] :
      contains(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.resources if s.sid == "DenyGuardedRoles"]), "arn:aws:iam::333333333333:role/${r}")
      ]) && contains(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.actions if s.sid == "DenyGuardedRoles"]), "iam:UpdateAssumeRolePolicy") && contains(
      flatten([for g in jsondecode(aws_iam_role_policy.deploy_pipeline_guard.policy).Statement : g.Action if g.Sid == "PipelineRoles"]), "iam:UpdateAssumeRolePolicy"
      ) && contains(flatten([for g in jsondecode(aws_iam_role_policy.deploy_pipeline_guard.policy).Statement : g.Resource if g.Sid == "PipelineRoles"]), "arn:aws:iam::333333333333:role/zuz-prod-pipeline*") && contains(
      one([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.actions if s.sid == "DenyServiceRoleChanges"]), "iam:UpdateAssumeRolePolicy"
    )
    error_message = "every role with a boundary of its own or none (zuz-deploy, zuz-break-glass, zuz-prod-pipeline*, the two service roles) is covered by a name-based deny of iam:UpdateAssumeRolePolicy, which is why DenyUnboundedRoles does not carry it"
  }

  # The guard policy's size, white space not counted (the evaluator measures the rendering below too).
  assert {
    condition = length(replace(jsonencode({
      Version = "2012-10-17"
      Statement = [for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : merge(
        { Sid = s.sid, Effect = s.effect, Action = tolist(s.actions), Resource = tolist(s.resources) },
        length(s.condition) == 0 ? {} : { Condition = { for c in s.condition : c.test => { (c.variable) = tolist(c.values) } } },
      )]
    }), "/\\s/", "")) <= 6144 - 1500
    error_message = "zuz-prod-boundary-guard stays under IAM's 6,144-character managed-policy limit with 1,500 to spare"
  }

  # zuz-deploy has PowerUserAccess and the three fences as managed policies today; this makes five, and a role holds at most ten.
  assert {
    condition     = aws_iam_role.deploy.name == "zuz-deploy" && length(regexall("resource \"aws_iam_role_policy_attachment\" \"deploy_[a-z_]+\" \\{[^}]*role\\s+= aws_iam_role.deploy.name", file("envs/prod/main.tf"))) == 5
    error_message = "zuz-deploy has five attached managed policies (PowerUserAccess, the tag, service and send fences, and the boundary guard); the limit is ten, the tests keep it at eight or fewer"
  }

  # zuz-iam-scope's DenyGuardedRoles refuses zuz-deploy any attach, detach or inline-policy change on itself: it cannot drop the guard policy.
  assert {
    condition = alltrue([
      for a in ["iam:AttachRolePolicy", "iam:DetachRolePolicy", "iam:PutRolePolicy", "iam:DeleteRolePolicy", "iam:PutRolePermissionsBoundary", "iam:DeleteRolePermissionsBoundary", "iam:UpdateAssumeRolePolicy"] :
      contains(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.actions if s.sid == "DenyGuardedRoles"]), a)
      ]) && one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.effect if s.sid == "DenyGuardedRoles"]) == "Deny" && contains(
      one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.resources if s.sid == "DenyGuardedRoles"]), "arn:aws:iam::333333333333:role/zuz-deploy"
    ) && length(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.condition if s.sid == "DenyGuardedRoles"])) == 0
    error_message = "DenyGuardedRoles (zuz-iam-scope) unconditionally denies zuz-deploy attaching or detaching a policy on itself, so it cannot detach zuz-prod-boundary-guard"
  }

  # The Terraform shape: the boundary and its guard are resources the operator applies; nothing grants zuz-deploy iam:CreatePolicy.
  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.deploy_iam.statement : !anytrue([for a in coalesce(s.actions, []) : a == "iam:CreatePolicy" || a == "iam:*"]) if s.effect == "Allow"
    ])
    error_message = "zuz-iam-scope grants no iam:CreatePolicy: the two policies are created and changed by an operator apply only"
  }

  # The statements for the evaluator runs below.
  assert {
    condition     = length(output.deploy_boundary_guard_statements) == 6
    error_message = "the guard policy exposes its six statements for the probes"
  }
}

# ---- the model: the guard policy's rendering against probes, then broken versions ---------------------------------------------

run "guard_model_faithful_rendering" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.zuz_deploy_cannot_create_an_unbounded_role_or_change_the_boundary.deploy_boundary_guard_statements : merge(
        merge({ Sid = s.sid, Effect = s.effect, Action = s.actions }, try({ Resource = s.resources }, { NotResource = s.not_resources })),
        length(try(s.conditions, [])) == 0 ? {} : { Condition = { for c in s.conditions : c.test => { (c.variable) = c.values } } },
      )]
    })
    probes = var.guard_probes
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "every probe gets its expected verdict (wrong: ${join(", ", output.mismatches)})"
  }

  assert {
    condition     = output.probe_count == length(var.guard_probes)
    error_message = "every guard probe was judged (${length(var.guard_probes)})"
  }
}

# The card's worry: a DenyUnboundedRoles written with StringNotEqualsIfExists. IAM treats a missing key as true for IfExists, so the deny
# still applies to a role with no boundary; the model agrees (this pins the behaviour, and fails if the policy is ever rewritten in a form
# that lets an unbounded role through).
run "guard_model_stringnotequalsifexists_still_denies_a_role_with_no_boundary" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.zuz_deploy_cannot_create_an_unbounded_role_or_change_the_boundary.deploy_boundary_guard_statements : merge(
        merge({ Sid = s.sid, Effect = s.effect, Action = s.actions }, try({ Resource = s.resources }, { NotResource = s.not_resources })),
        length(try(s.conditions, [])) == 0 ? {} : { Condition = { for c in s.conditions : "${c.test}IfExists" => { (c.variable) = c.values } } },
      )]
    })
    probes = var.guard_probes
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "the IfExists form denies the same probes (wrong: ${join(", ", output.mismatches)})"
  }
}

# A DenyUnboundedRoles that tests only for a missing boundary (Null) lets a role with some other boundary through.
run "guard_model_broken_null_only_lets_a_role_with_another_boundary_through" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.zuz_deploy_cannot_create_an_unbounded_role_or_change_the_boundary.deploy_boundary_guard_statements : merge(
        merge({ Sid = s.sid, Effect = s.effect, Action = s.actions }, try({ Resource = s.resources }, { NotResource = s.not_resources })),
        length(try(s.conditions, [])) == 0 ? {} : { Condition = { Null = { "iam:PermissionsBoundary" = ["true"] } } },
      )]
    })
    probes = var.guard_probes
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(sort([for k, p in var.guard_probes : k if strcontains(k, "other_boundary") && p.denied]))
    error_message = "exactly the probes that name another boundary are let through (got: ${join(", ", output.mismatches)})"
  }
}

# A guard whose DenyUnboundedRoles lacks the condition denies every zuz-* role change, a bounded one too: the bounded probes catch it.
run "guard_model_broken_without_the_condition_refuses_bounded_roles" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version   = "2012-10-17"
      Statement = [for s in run.zuz_deploy_cannot_create_an_unbounded_role_or_change_the_boundary.deploy_boundary_guard_statements : merge({ Sid = s.sid, Effect = s.effect, Action = s.actions }, try({ Resource = s.resources }, { NotResource = s.not_resources }))]
    })
    probes = var.guard_probes
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(sort([for k, p in var.guard_probes : k if strcontains(k, "_bounded_") && !p.denied]))
    error_message = "exactly the probes of bounded roles are refused (got: ${join(", ", output.mismatches)})"
  }
}

# A guard without the boundary-policy statement leaves the boundary open to a new default version.
run "guard_model_broken_without_the_policy_statement_lets_the_boundary_change" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.zuz_deploy_cannot_create_an_unbounded_role_or_change_the_boundary.deploy_boundary_guard_statements : merge(
        merge({ Sid = s.sid, Effect = s.effect, Action = s.actions }, try({ Resource = s.resources }, { NotResource = s.not_resources })),
        length(try(s.conditions, [])) == 0 ? {} : { Condition = { for c in s.conditions : c.test => { (c.variable) = c.values } } },
      ) if s.sid != "DenyBoundaryPolicies"]
    })
    probes = var.guard_probes
  }

  assert {
    condition     = length(output.mismatches) == 15 && alltrue([for m in output.mismatches : startswith(m, "policy_") || startswith(m, "pipeline_boundary_") || startswith(m, "service_boundary_")])
    error_message = "exactly the six policy-change probes, the five on the pipeline boundary and the four on the service-role boundary are let through (got: ${join(", ", output.mismatches)})"
  }
}

# A guard without DenyServiceRoleChanges lets zuz-deploy retrust a service role (so another principal could use it), re-policy, re-bound or re-tag it.
run "guard_model_broken_without_the_service_role_changes_statement" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.zuz_deploy_cannot_create_an_unbounded_role_or_change_the_boundary.deploy_boundary_guard_statements : merge(
        merge({ Sid = s.sid, Effect = s.effect, Action = s.actions }, try({ Resource = s.resources }, { NotResource = s.not_resources })),
        length(try(s.conditions, [])) == 0 ? {} : { Condition = { for c in s.conditions : c.test => { (c.variable) = c.values } } },
      ) if s.sid != "DenyServiceRoleChanges"]
    })
    probes = var.guard_probes
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(sort([for k, p in var.guard_probes : k if startswith(k, "service_role_") && p.denied]))
    error_message = "exactly the service-role change probes (retrust, policy, attach, detach, boundary, tag, untag, delete) are let through (got: ${join(", ", output.mismatches)})"
  }

  assert {
    condition     = length(output.mismatches) == 11
    error_message = "eleven service-role change probes exist and all are caught (got ${length(output.mismatches)})"
  }
}

# A guard whose DenyUnboundedRoles still names zuz-* (not NotResource) refuses the service roles their own boundary: the probe of a service role
# created with zuz-prod-service-role-boundary is refused (the exemption is the whole point).
run "guard_model_broken_unbounded_roles_without_the_service_role_exemption" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.zuz_deploy_cannot_create_an_unbounded_role_or_change_the_boundary.deploy_boundary_guard_statements : merge(
        { Sid = s.sid, Effect = s.effect, Action = s.actions, Resource = s.sid == "DenyUnboundedRoles" ? ["arn:aws:iam::333333333333:role/zuz-*"] : try(s.resources, ["*"]) },
        length(try(s.conditions, [])) == 0 ? {} : { Condition = { for c in s.conditions : c.test => { (c.variable) = c.values } } },
      )]
    })
    probes = var.guard_probes
  }

  assert {
    condition     = contains(output.mismatches, "create_role_service_role_bounded_allowed")
    error_message = "a guard without the exemption refuses a service role created with its own boundary (got: ${join(", ", output.mismatches)})"
  }
}

# ---- the model: the boundary's rendering against probes -----------------------------------------------------------------------------
# The evaluator runs with its Allow ceiling on: an action no Allow statement covers (outside the allow-list) counts as denied.
# GuardAndApproverPolicyDetach (the pipeline guard's ArnEquals statement on policy detaches) is not in the boundary: iam is outside the list.

run "boundary_model_faithful_rendering" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.the_boundary_is_a_ceiling_with_denies.deploy_boundary_statements : merge(
        { Sid = s.sid, Effect = s.effect, Action = s.actions, Resource = s.resources },
        length(s.conditions) == 0 ? {} : { Condition = { for c in s.conditions : c.test => { (c.variable) = c.values } } },
      ) if s.sid != "GuardAndApproverPolicyDetach"]
    })
    probes = var.boundary_probes
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "every probe gets its expected verdict (wrong: ${join(", ", output.mismatches)})"
  }

  assert {
    condition     = output.probe_count == 31
    error_message = "the probe set is the one this file lists (31)"
  }
}

# A boundary built without the pipeline guard's statements lets a bounded role approve, start or retarget the prod pipeline.
run "boundary_model_broken_without_the_pipeline_guard" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.the_boundary_is_a_ceiling_with_denies.deploy_boundary_statements : merge(
        { Sid = s.sid, Effect = s.effect, Action = s.actions, Resource = s.resources },
        length(s.conditions) == 0 ? {} : { Condition = { for c in s.conditions : c.test => { (c.variable) = c.values } } },
      ) if contains(["Ceiling", "DenyIamWrites", "DenyDeployRoles", "DenyBreakGlassAlarm"], s.sid)]
    })
    probes = var.boundary_probes
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(sort([for k, p in var.boundary_probes : k if p.denied && !startswith(k, "alarm_") && !startswith(k, "iam_") && k != "assume_break_glass"]))
    error_message = "exactly the pipeline guard's probes are let through, assume_break_glass staying denied by DenyDeployRoles (got: ${join(", ", output.mismatches)})"
  }
}

# A boundary without DenyBreakGlassAlarm lets a bounded role delete or retarget the rule that pages on an assume of break-glass.
run "boundary_model_broken_without_the_break_glass_alarm" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.the_boundary_is_a_ceiling_with_denies.deploy_boundary_statements : merge(
        { Sid = s.sid, Effect = s.effect, Action = s.actions, Resource = s.resources },
        length(s.conditions) == 0 ? {} : { Condition = { for c in s.conditions : c.test => { (c.variable) = c.values } } },
      ) if s.sid != "GuardAndApproverPolicyDetach" && s.sid != "DenyBreakGlassAlarm"]
    })
    probes = var.boundary_probes
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["alarm_rule_delete", "alarm_rule_retarget"])
    error_message = "exactly the alarm probes are let through (got: ${join(", ", output.mismatches)})"
  }
}

# A boundary whose ArtifactKey statement lost its alias condition would deny key changes on every key in the account: the unjudged-key probe catches it.
run "boundary_model_broken_key_deny_without_the_alias_condition" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.the_boundary_is_a_ceiling_with_denies.deploy_boundary_statements : merge(
        { Sid = s.sid, Effect = s.effect, Action = s.actions, Resource = s.resources },
        length(s.conditions) == 0 || s.sid == "ArtifactKey" ? {} : { Condition = { for c in s.conditions : c.test => { (c.variable) = c.values } } },
      ) if s.sid != "GuardAndApproverPolicyDetach"]
    })
    probes = var.boundary_probes
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["other_key_disable_not_judged"])
    error_message = "exactly the unjudged-key probe is refused (got: ${join(", ", output.mismatches)})"
  }
}

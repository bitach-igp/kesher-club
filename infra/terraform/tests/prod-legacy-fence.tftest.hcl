# T-1312: prod's zuz-deploy holds PowerUserAccess on *, in an account that also runs legacy systems (Metabase, MariaDB, Elasticsearch,
# Lambdas, EC2, the bpay-terraform-state bucket, SES and SMS identities). envs/prod gives it an inline policy, zuz-prod-legacy-fence: a
# Deny per service on every resource that is not named as ZuZ names its own (NotResource), so no list of legacy resources lives in the
# code and a new legacy resource is fenced the day it exists. These tests check:
#   - the policy is composed from the partition, var.account_id and var.domain: no literal account id, region or legacy name in the
#     code that builds it, and the patterns follow the inputs;
#   - the fence denies the legacy probes (write, delete, policy and data-read actions alike, the names only here), leaves out what the
#     card leaves out (ses:Send*, sms-voice:SendTextMessage, the actions whose resource is `*`), and denies nothing ZuZ's own step 0
#     inventory names (the probes a ZuZ resource makes), judged by tests/fence-evaluator, a test-only model of IAM evaluation;
#   - broken versions of the fence, judged by the same evaluator against the same probes, are caught by exactly the probes named;
#   - the three inline policies on zuz-deploy stay under IAM's aggregate limit of 10,240 characters.
# The evaluator is our reading of IAM: it cannot catch a misreading the policy shares. Mock providers only: nothing reaches AWS.
# Not covered: the fence binds nothing until an operator applies envs/prod (docs/setup/prod-legacy.md has the post-apply probe).

mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111" }
  }
  mock_data "aws_region" {
    defaults = { name = "eu-west-1" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_iam_group" {
    defaults = { users = [] }
  }
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-000000000001" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::zuz-prod-logs-111111111111", id = "zuz-prod-logs-111111111111" }
  }
  mock_resource "aws_iam_policy" {
    defaults = { arn = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard" }
  }
  mock_resource "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:eu-west-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf" }
  }
}

# envs/prod declares these aliases; unmocked they would look for credentials.
mock_provider "aws" {
  alias = "dr"
}

mock_provider "aws" {
  alias = "ses"
}

mock_provider "aws" {
  alias = "dns"
}

# T-1307: the roots' aws.edge provider (CloudFront, us-east-1), mocked so it never looks for real credentials.
mock_provider "aws" {
  alias = "edge"
  mock_data "aws_region" { defaults = { name = "us-east-1" } }
}

variables {
  # envs/prod's inputs (the evaluator runs ignore them).
  break_glass_principal_arns = ["arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_ZuzAdmin_0123456789abcdef"]
  account_id                 = "111111111111"
  region                     = "eu-west-1"
  domain                     = "zuz.example"
  shared_account_id          = "222222222222"
  hosted_zone_id             = "Z0000000000000000000"
  ecr_registry               = "222222222222.dkr.ecr.eu-west-1.amazonaws.com"
  image_tag                  = "sha-abc123abc123"
  image_digests              = { api = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", worker = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", admin = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd", migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }
  locked_backup_vault_arn    = "arn:aws:backup:eu-central-1:222222222222:backup-vault:zuz-locked"
  temporal_address           = "temporal.zuz.internal:7233"
  temporal_namespace         = "zuz"
  admin_oidc_issuer          = "https://identitycenter.example/oidc"
  admin_oidc_client_id       = "zuz-admin"
  admin_oidc_jwks_url        = "https://identitycenter.example/oidc/keys"
  pager_endpoint             = "https://events.pager.example/integration/test/enqueue"

  # The evaluator's probes: the resource is the one AWS evaluates (from the Service Authorization Reference; `*` for an account-level
  # call). The legacy names are here and nowhere in the code. Account 111111111111, region eu-west-1.
  probes = {
    s3_legacy_state_bucket_policy        = { action = "s3:PutBucketPolicy", resource = "arn:aws:s3:::bpay-terraform-state", denied = true }
    s3_legacy_state_bucket_delete        = { action = "s3:DeleteBucket", resource = "arn:aws:s3:::bpay-terraform-state", denied = true }
    s3_legacy_state_bucket_list          = { action = "s3:ListBucket", resource = "arn:aws:s3:::bpay-terraform-state", denied = true }
    s3_legacy_state_object_read          = { action = "s3:GetObject", resource = "arn:aws:s3:::bpay-terraform-state/envs/prod.tfstate", denied = true }
    s3_legacy_state_object_write         = { action = "s3:PutObject", resource = "arn:aws:s3:::bpay-terraform-state/envs/prod.tfstate", denied = true }
    s3_legacy_state_object_delete        = { action = "s3:DeleteObject", resource = "arn:aws:s3:::bpay-terraform-state/envs/prod.tfstate", denied = true }
    rds_legacy_mariadb_delete            = { action = "rds:DeleteDBInstance", resource = "arn:aws:rds:eu-west-1:111111111111:db:legacy-mariadb", denied = true }
    rds_legacy_mariadb_modify            = { action = "rds:ModifyDBInstance", resource = "arn:aws:rds:eu-west-1:111111111111:db:legacy-mariadb", denied = true }
    rds_legacy_mariadb_snapshot_delete   = { action = "rds:DeleteDBSnapshot", resource = "arn:aws:rds:eu-west-1:111111111111:snapshot:legacy-mariadb-final", denied = true }
    rds_legacy_mariadb_snapshot_restore  = { action = "rds:RestoreDBInstanceFromDBSnapshot", resource = "arn:aws:rds:eu-west-1:111111111111:snapshot:legacy-mariadb-final", denied = true }
    es_legacy_domain_query               = { action = "es:ESHttpGet", resource = "arn:aws:es:eu-west-1:111111111111:domain/legacy-search/_search", denied = true }
    es_legacy_domain_delete              = { action = "es:DeleteDomain", resource = "arn:aws:es:eu-west-1:111111111111:domain/legacy-search", denied = true }
    lambda_legacy_invoke                 = { action = "lambda:InvokeFunction", resource = "arn:aws:lambda:eu-west-1:111111111111:function:legacy-etl", denied = true }
    lambda_legacy_code_update            = { action = "lambda:UpdateFunctionCode", resource = "arn:aws:lambda:eu-west-1:111111111111:function:legacy-etl", denied = true }
    lambda_legacy_delete                 = { action = "lambda:DeleteFunction", resource = "arn:aws:lambda:eu-west-1:111111111111:function:legacy-etl", denied = true }
    dynamodb_legacy_read                 = { action = "dynamodb:GetItem", resource = "arn:aws:dynamodb:eu-west-1:111111111111:table/legacy-orders", denied = true }
    dynamodb_legacy_scan                 = { action = "dynamodb:Scan", resource = "arn:aws:dynamodb:eu-west-1:111111111111:table/legacy-orders", denied = true }
    dynamodb_legacy_table_delete         = { action = "dynamodb:DeleteTable", resource = "arn:aws:dynamodb:eu-west-1:111111111111:table/legacy-orders", denied = true }
    secrets_legacy_read                  = { action = "secretsmanager:GetSecretValue", resource = "arn:aws:secretsmanager:eu-west-1:111111111111:secret:legacy/db-AbCdEf", denied = true }
    secrets_legacy_delete                = { action = "secretsmanager:DeleteSecret", resource = "arn:aws:secretsmanager:eu-west-1:111111111111:secret:legacy/db-AbCdEf", denied = true }
    secrets_legacy_policy                = { action = "secretsmanager:PutResourcePolicy", resource = "arn:aws:secretsmanager:eu-west-1:111111111111:secret:legacy/db-AbCdEf", denied = true }
    ssm_legacy_read                      = { action = "ssm:GetParameter", resource = "arn:aws:ssm:eu-west-1:111111111111:parameter/legacy/metabase/db-password", denied = true }
    ssm_legacy_write                     = { action = "ssm:PutParameter", resource = "arn:aws:ssm:eu-west-1:111111111111:parameter/legacy/metabase/db-password", denied = true }
    ssm_legacy_delete                    = { action = "ssm:DeleteParameter", resource = "arn:aws:ssm:eu-west-1:111111111111:parameter/legacy/metabase/db-password", denied = true }
    logs_legacy_lambda_group_delete      = { action = "logs:DeleteLogGroup", resource = "arn:aws:logs:eu-west-1:111111111111:log-group:/aws/lambda/legacy-etl", denied = true }
    logs_legacy_lambda_group_read        = { action = "logs:GetLogEvents", resource = "arn:aws:logs:eu-west-1:111111111111:log-group:/aws/lambda/legacy-etl:log-stream:2026/12/01", denied = true }
    logs_legacy_rds_group_delete         = { action = "logs:DeleteLogGroup", resource = "arn:aws:logs:eu-west-1:111111111111:log-group:/aws/rds/instance/legacy-mariadb/error", denied = true }
    logs_legacy_rds_group_retention      = { action = "logs:PutRetentionPolicy", resource = "arn:aws:logs:eu-west-1:111111111111:log-group:/aws/rds/instance/legacy-mariadb/error", denied = true }
    logs_legacy_other_group_delete       = { action = "logs:DeleteLogGroup", resource = "arn:aws:logs:eu-west-1:111111111111:log-group:/legacy/metabase", denied = true }
    ses_legacy_identity_create           = { action = "ses:CreateEmailIdentity", resource = "arn:aws:ses:eu-west-1:111111111111:identity/legacy.example", denied = true }
    ses_legacy_identity_delete           = { action = "ses:DeleteEmailIdentity", resource = "arn:aws:ses:eu-west-1:111111111111:identity/legacy.example", denied = true }
    ses_legacy_identity_dkim             = { action = "ses:PutEmailIdentityDkimAttributes", resource = "arn:aws:ses:eu-west-1:111111111111:identity/legacy.example", denied = true }
    ses_legacy_identity_tag              = { action = "ses:TagResource", resource = "arn:aws:ses:eu-west-1:111111111111:identity/legacy.example", denied = true }
    ses_legacy_configuration_set_delete  = { action = "ses:DeleteConfigurationSet", resource = "arn:aws:ses:eu-west-1:111111111111:configuration-set/legacy-set", denied = true }
    sms_legacy_pool_delete               = { action = "sms-voice:DeletePool", resource = "arn:aws:sms-voice:eu-west-1:111111111111:pool/pool-0123456789abcdef0123456789abcdef", denied = true }
    sms_legacy_pool_update               = { action = "sms-voice:UpdatePool", resource = "arn:aws:sms-voice:eu-west-1:111111111111:pool/pool-0123456789abcdef0123456789abcdef", denied = true }
    sms_legacy_configuration_set_delete  = { action = "sms-voice:DeleteConfigurationSet", resource = "arn:aws:sms-voice:eu-west-1:111111111111:configuration-set/legacy-sms", denied = true }
    sms_legacy_configuration_set_tag     = { action = "sms-voice:TagResource", resource = "arn:aws:sms-voice:eu-west-1:111111111111:configuration-set/legacy-sms", denied = true }
    ses_send_stays_out                   = { action = "ses:SendEmail", resource = "arn:aws:ses:eu-west-1:111111111111:identity/legacy.example", denied = false }
    sms_send_stays_out                   = { action = "sms-voice:SendTextMessage", resource = "arn:aws:sms-voice:eu-west-1:111111111111:phone-number/phone-0123456789abcdef0123456789abcdef", denied = false }
    s3_list_all_buckets                  = { action = "s3:ListAllMyBuckets", resource = "*", denied = false }
    s3_account_public_access_block_read  = { action = "s3:GetAccountPublicAccessBlock", resource = "*", denied = false }
    s3_account_public_access_block_write = { action = "s3:PutAccountPublicAccessBlock", resource = "*", denied = false }
    rds_describe_all                     = { action = "rds:DescribeDBInstances", resource = "*", denied = false }
    rds_describe_of_the_mariadb_instance = { action = "rds:DescribeDBInstances", resource = "arn:aws:rds:eu-west-1:111111111111:db:legacy-mariadb", denied = false }
    logs_describe_log_groups             = { action = "logs:DescribeLogGroups", resource = "*", denied = false }
    logs_put_resource_policy             = { action = "logs:PutResourcePolicy", resource = "*", denied = false }
    logs_create_log_delivery             = { action = "logs:CreateLogDelivery", resource = "*", denied = false }
    ssm_describe_parameters              = { action = "ssm:DescribeParameters", resource = "*", denied = false }
    secrets_list                         = { action = "secretsmanager:ListSecrets", resource = "*", denied = false }
    zuz_s3_logs_bucket_create            = { action = "s3:CreateBucket", resource = "arn:aws:s3:::zuz-prod-logs-111111111111", denied = false }
    zuz_s3_logs_bucket_policy            = { action = "s3:PutBucketPolicy", resource = "arn:aws:s3:::zuz-prod-logs-111111111111", denied = false }
    zuz_s3_logs_bucket_lifecycle         = { action = "s3:PutLifecycleConfiguration", resource = "arn:aws:s3:::zuz-prod-logs-111111111111", denied = false }
    zuz_s3_logs_bucket_list              = { action = "s3:ListBucket", resource = "arn:aws:s3:::zuz-prod-logs-111111111111", denied = false }
    zuz_s3_web_object_write              = { action = "s3:PutObject", resource = "arn:aws:s3:::zuz-prod-web-111111111111/index.html", denied = false }
    zuz_s3_web_object_read               = { action = "s3:GetObject", resource = "arn:aws:s3:::zuz-prod-web-111111111111/index.html", denied = false }
    zuz_rds_instance_create              = { action = "rds:CreateDBInstance", resource = "arn:aws:rds:eu-west-1:111111111111:db:zuz-prod", denied = false }
    zuz_rds_replica_modify               = { action = "rds:ModifyDBInstance", resource = "arn:aws:rds:eu-west-1:111111111111:db:zuz-prod-replica", denied = false }
    zuz_rds_final_snapshot               = { action = "rds:CreateDBSnapshot", resource = "arn:aws:rds:eu-west-1:111111111111:snapshot:zuz-prod-final", denied = false }
    zuz_rds_automated_snapshot_delete    = { action = "rds:DeleteDBSnapshot", resource = "arn:aws:rds:eu-west-1:111111111111:snapshot:rds:zuz-prod-2026-12-01-03-00", denied = false }
    zuz_rds_parameter_group_create       = { action = "rds:CreateDBParameterGroup", resource = "arn:aws:rds:eu-west-1:111111111111:pg:zuz-prod", denied = false }
    zuz_rds_subnet_group_create          = { action = "rds:CreateDBSubnetGroup", resource = "arn:aws:rds:eu-west-1:111111111111:subgrp:zuz-prod", denied = false }
    zuz_rds_default_parameter_group      = { action = "rds:CreateDBInstance", resource = "arn:aws:rds:eu-west-1:111111111111:pg:default.postgres16", denied = false }
    zuz_rds_default_option_group         = { action = "rds:CreateDBInstance", resource = "arn:aws:rds:eu-west-1:111111111111:og:default:postgres-16", denied = false }
    zuz_rds_tag                          = { action = "rds:AddTagsToResource", resource = "arn:aws:rds:eu-west-1:111111111111:db:zuz-prod", denied = false }
    zuz_secret_create                    = { action = "secretsmanager:CreateSecret", resource = "arn:aws:secretsmanager:eu-west-1:111111111111:secret:zuz/prod/db-app-password-AbCdEf", denied = false }
    zuz_secret_tag                       = { action = "secretsmanager:TagResource", resource = "arn:aws:secretsmanager:eu-west-1:111111111111:secret:zuz/prod/jwt-signing-key-AbCdEf", denied = false }
    zuz_parameter_deployed_record        = { action = "ssm:PutParameter", resource = "arn:aws:ssm:eu-west-1:111111111111:parameter/zuz/prod/deployed-api", denied = false }
    zuz_parameter_deploy_in_progress     = { action = "ssm:DeleteParameter", resource = "arn:aws:ssm:eu-west-1:111111111111:parameter/zuz/prod/deploy-in-progress", denied = false }
    zuz_log_group_service                = { action = "logs:CreateLogGroup", resource = "arn:aws:logs:eu-west-1:111111111111:log-group:/zuz/zuz-prod-api-il", denied = false }
    zuz_log_group_migrate_retention      = { action = "logs:PutRetentionPolicy", resource = "arn:aws:logs:eu-west-1:111111111111:log-group:/zuz/zuz-prod-migrate", denied = false }
    zuz_log_group_flow_logs_key          = { action = "logs:AssociateKmsKey", resource = "arn:aws:logs:eu-west-1:111111111111:log-group:/zuz/zuz-prod/vpc-flow-logs", denied = false }
    zuz_log_group_vpn_tag                = { action = "logs:TagResource", resource = "arn:aws:logs:eu-west-1:111111111111:log-group:/zuz/zuz-prod/client-vpn", denied = false }
    zuz_log_group_waf                    = { action = "logs:CreateLogGroup", resource = "arn:aws:logs:eu-west-1:111111111111:log-group:aws-waf-logs-zuz-prod", denied = false }
    zuz_ses_identity_create              = { action = "ses:CreateEmailIdentity", resource = "arn:aws:ses:eu-west-1:111111111111:identity/zuz.example", denied = false }
    zuz_ses_identity_dkim                = { action = "ses:PutEmailIdentityDkimAttributes", resource = "arn:aws:ses:eu-west-1:111111111111:identity/zuz.example", denied = false }
    zuz_ses_configuration_set_create     = { action = "ses:CreateConfigurationSet", resource = "arn:aws:ses:eu-west-1:111111111111:configuration-set/zuz-prod", denied = false }
    lambda_create_even_zuz_named         = { action = "lambda:CreateFunction", resource = "arn:aws:lambda:eu-west-1:111111111111:function:zuz-prod-hook", denied = true }
    dynamodb_create_even_zuz_named       = { action = "dynamodb:CreateTable", resource = "arn:aws:dynamodb:eu-west-1:111111111111:table/zuz-prod-lock", denied = true }
    es_create_even_zuz_named             = { action = "es:CreateDomain", resource = "arn:aws:es:eu-west-1:111111111111:domain/zuz-prod-search", denied = true }
    lambda_list_functions                = { action = "lambda:ListFunctions", resource = "*", denied = true }
    # Round 1 review: newly fenced actions (the broken-version run below removes exactly these).
    ses_legacy_set_notification_topic    = { action = "ses:SetIdentityNotificationTopic", resource = "arn:aws:ses:eu-west-1:111111111111:identity/legacy.example", denied = true }
    ses_legacy_verify_domain             = { action = "ses:VerifyDomainIdentity", resource = "*", denied = true }
    ses_legacy_active_rule_set           = { action = "ses:SetActiveReceiptRuleSet", resource = "*", denied = true }
    rds_legacy_apply_maintenance         = { action = "rds:ApplyPendingMaintenanceAction", resource = "arn:aws:rds:eu-west-1:111111111111:db:legacy-mariadb", denied = true }
    rds_legacy_reset_parameter_group     = { action = "rds:ResetDBParameterGroup", resource = "arn:aws:rds:eu-west-1:111111111111:pg:legacy-mariadb-params", denied = true }
    rds_legacy_iam_login                 = { action = "rds-db:connect", resource = "arn:aws:rds-db:eu-west-1:111111111111:dbuser:db-ABCDEFGHIJKLMNOPQRSTUVWXYZ/admin", denied = true }
    secrets_legacy_remove_replica_region = { action = "secretsmanager:RemoveRegionsFromReplication", resource = "arn:aws:secretsmanager:eu-west-1:111111111111:secret:legacy/db-AbCdEf", denied = true }
    secrets_legacy_stop_replica          = { action = "secretsmanager:StopReplicationToReplica", resource = "arn:aws:secretsmanager:eu-west-1:111111111111:secret:legacy/db-AbCdEf", denied = true }
    secrets_legacy_cancel_rotation       = { action = "secretsmanager:CancelRotateSecret", resource = "arn:aws:secretsmanager:eu-west-1:111111111111:secret:legacy/db-AbCdEf", denied = true }
    logs_legacy_account_policy           = { action = "logs:PutAccountPolicy", resource = "*", denied = true }
    logs_legacy_index_policy             = { action = "logs:PutIndexPolicy", resource = "*", denied = true }
    logs_legacy_transformer              = { action = "logs:PutTransformer", resource = "arn:aws:logs:eu-west-1:111111111111:log-group:/aws/lambda/legacy-etl", denied = true }
    # Copy-out paths: a legacy source copied into a zuz-* target is refused on the source.
    rds_legacy_snapshot_copy_out = { action = "rds:CopyDBSnapshot", resource = "arn:aws:rds:eu-west-1:111111111111:snapshot:legacy-mariadb-final", denied = true }
    secrets_legacy_replicate_out = { action = "secretsmanager:ReplicateSecretToRegions", resource = "arn:aws:secretsmanager:eu-west-1:111111111111:secret:legacy/db-AbCdEf", denied = true }
  }
}

# ---- the structure ------------------------------------------------------------------------------------------------------------

run "fence_plan" {
  command = plan

  module {
    source = "./envs/prod"
  }

  plan_options {
    target = [aws_iam_role_policy.deploy_legacy_fence, aws_iam_role_policy.deploy_pipeline_guard, aws_iam_role_policy.deploy_iam]
  }

  assert {
    condition     = aws_iam_role_policy.deploy_legacy_fence.name == "zuz-prod-legacy-fence" && aws_iam_role_policy.deploy_legacy_fence.role == aws_iam_role.deploy.name && aws_iam_role.deploy.name == "zuz-deploy"
    error_message = "zuz-deploy has an inline policy zuz-prod-legacy-fence"
  }

  # One Deny per service, each on the names ZuZ gives its own (NotResource), never on a Resource list.
  assert {
    condition = toset([for s in data.aws_iam_policy_document.legacy_fence.statement : s.sid]) == toset([
      "LegacyS3", "LegacyRds", "LegacyElasticsearch", "LegacyLambda", "LegacyDynamoDb", "LegacySecrets", "LegacyParameters", "LegacyLogs",
      "LegacySesManage", "LegacySmsManage",
    ])
    error_message = "one statement per fenced service: S3, RDS, OpenSearch/Elasticsearch, Lambda, DynamoDB, Secrets Manager, SSM, CloudWatch Logs, SES, SMS"
  }

  assert {
    condition = alltrue([for s in data.aws_iam_policy_document.legacy_fence.statement :
      s.effect == "Deny" && (length((s.not_resources == null ? tolist([]) : tolist(s.not_resources))) > 0) != (length((s.resources == null ? tolist([]) : tolist(s.resources))) > 0) && (length((s.resources == null ? tolist([]) : tolist(s.resources))) == 0 || jsonencode(tolist(s.resources)) == jsonencode(["*"])) && try(length(s.not_actions), 0) == 0 && length(s.actions) > 0 && try(length(s.condition), 0) == 0 && try(length(s.principals), 0) == 0
    ])
    error_message = "every statement is an unconditional Deny of actions on NotResource (the ZuZ names), nothing else"
  }

  assert {
    condition     = alltrue([for s in data.aws_iam_policy_document.legacy_fence.statement : alltrue([for r in(s.not_resources == null ? tolist([]) : tolist(s.not_resources)) : !contains(["*", "arn:aws:*", "arn:aws:s3:::*"], r)])]) && alltrue([for s in data.aws_iam_policy_document.legacy_fence.statement : alltrue([for a in s.actions : a != "*" && strcontains(a, ":")])])
    error_message = "no catch-all resource or action"
  }

  # The statements the data source renders are the local the output exposes (what the evaluator runs judge, and T-1314 reuses).
  assert {
    condition = jsonencode([for s in output.legacy_fence_statements : { sid = s.sid, actions = sort(s.actions), not_resources = sort(try(s.not_resources, [])), resources = sort(try(s.resources, [])) }]) == jsonencode([
      for s in data.aws_iam_policy_document.legacy_fence.statement : { sid = s.sid, actions = sort(tolist(s.actions)), not_resources = sort((s.not_resources == null ? tolist([]) : tolist(s.not_resources))), resources = sort((s.resources == null ? tolist([]) : tolist(s.resources))) }
    ])
    error_message = "the policy document is built from the local the output exposes"
  }

  # Composed from the partition, var.account_id and var.domain: every account-scoped pattern pins var.account_id (S3 has none), SES's
  # identity is var.domain, and no pattern names a region.
  assert {
    condition = alltrue([for s in data.aws_iam_policy_document.legacy_fence.statement : alltrue([
      for r in(s.not_resources == null ? tolist([]) : tolist(s.not_resources)) : startswith(r, "arn:aws:") && (startswith(r, "arn:aws:s3:::") || strcontains(r, ":*:111111111111:"))
    ])])
    error_message = "every pattern is arn:<partition>:<service>:*:<var.account_id>: (any region), or an S3 name"
  }

  assert {
    condition     = contains(one([for s in data.aws_iam_policy_document.legacy_fence.statement : s.not_resources if s.sid == "LegacySesManage"]), "arn:aws:ses:*:111111111111:identity/zuz.example")
    error_message = "the SES identity pattern is var.domain, exactly"
  }

  # The name rule: what a ZuZ resource must be called (docs/setup/prod-legacy.md).
  assert {
    condition = alltrue([
      toset(one([for s in data.aws_iam_policy_document.legacy_fence.statement : s.not_resources if s.sid == "LegacyS3"])) == toset(["arn:aws:s3:::zuz-*"]),
      toset(one([for s in data.aws_iam_policy_document.legacy_fence.statement : s.not_resources if s.sid == "LegacySecrets"])) == toset(["arn:aws:secretsmanager:*:111111111111:secret:zuz/*"]),
      toset(one([for s in data.aws_iam_policy_document.legacy_fence.statement : s.not_resources if s.sid == "LegacyParameters"])) == toset(["arn:aws:ssm:*:111111111111:parameter/zuz/*"]),
      toset(one([for s in data.aws_iam_policy_document.legacy_fence.statement : s.not_resources if s.sid == "LegacyLogs"])) == toset(["arn:aws:logs:*:111111111111:log-group:/zuz/*", "arn:aws:logs:*:111111111111:log-group:aws-waf-logs-zuz-*"]),
    ])
    error_message = "buckets zuz-*, secrets zuz/*, parameters /zuz/*, log groups /zuz/* and aws-waf-logs-zuz-* (never /aws/*)"
  }

  # ses:Send* and sms-voice:SendTextMessage stay out of this fence (T-1318 adds the send rule with its carve-out).
  assert {
    condition = alltrue([for s in data.aws_iam_policy_document.legacy_fence.statement : alltrue([
      for a in s.actions : !strcontains(lower(a), "send") && !startswith(lower(a), "ses:*") && !startswith(lower(a), "sms-voice:*")
    ])])
    error_message = "no send action, and no service-wide wildcard on SES or SMS (phone numbers have generated ids)"
  }

  # The name rule's patterns follow the inputs (a second account and domain).
  # The code that builds the policy holds no literal account id, region or legacy name (comments aside).
  assert {
    condition = (
      aws_iam_role_policy.deploy_legacy_fence.name != "" &&
      !can(regex("[0-9]{12}", join("\n", [for l in split("\n", regex("(?s)# ---- legacy fence \\(T-1312\\).*?# T-0085: the prod pipeline", file("envs/prod/main.tf"))) : l if !startswith(trimspace(l), "#")]))) &&
      !can(regex("[a-z]{2}-[a-z]+-[0-9]", join("\n", [for l in split("\n", regex("(?s)# ---- legacy fence \\(T-1312\\).*?# T-0085: the prod pipeline", file("envs/prod/main.tf"))) : l if !startswith(trimspace(l), "#")]))) &&
      !can(regex("(?i)bpay|metabase|mariadb|legacy-(search|etl|orders)|legacy[.]example|terraform-state", join("\n", [for l in split("\n", regex("(?s)# ---- legacy fence \\(T-1312\\).*?# T-0085: the prod pipeline", file("envs/prod/main.tf"))) : l if !startswith(trimspace(l), "#")])))
    )
    error_message = "the fence is composed from the partition, var.account_id and var.domain: no literal account id, region or legacy name"
  }

  # The names the patterns assume are the names the modules give (the step 0 inventory; a rename must change the fence in the same card).
  assert {
    condition = aws_iam_role_policy.deploy_legacy_fence.name != "" && alltrue([
      strcontains(file("modules/ecs-service/main.tf"), "= \"/zuz/$${var.name}\""),
      strcontains(file("modules/migrate-task/main.tf"), "= \"/zuz/$${var.name}\""),
      strcontains(file("modules/network/main.tf"), "= \"/zuz/$${var.name}/vpc-flow-logs\""),
      strcontains(file("modules/network/main.tf"), "= \"/zuz/$${var.name}/client-vpn\""),
      strcontains(file("modules/alb/main.tf"), "= \"aws-waf-logs-$${var.name}\""),
      strcontains(file("modules/secrets/main.tf"), "= \"$${var.prefix}/$${each.key}\""),
      strcontains(file("envs/prod/main.tf"), "= \"zuz/$${local.env}\""),
      strcontains(file("modules/rds/main.tf"), "identifier = var.name"),
      strcontains(file("modules/rds/main.tf"), "\"$${var.name}-replica\""),
      strcontains(file("modules/rds/main.tf"), "\"$${var.name}-final\""),
      strcontains(file("modules/ses/main.tf"), "= var.domain"),
      strcontains(file("modules/ses/main.tf"), "configuration_set_name = var.name"),
      strcontains(file("envs/prod/main.tf"), "= \"zuz-$${local.env}\""),
      strcontains(file("envs/prod/main.tf"), "= \"$${local.name}-logs-$${var.account_id}\""),
      strcontains(file("envs/prod/main.tf"), "= \"$${local.name}-web-$${var.account_id}\""),
    ])
    error_message = "the modules still name their resources zuz-prod*, zuz/prod/..., /zuz/... and aws-waf-logs-zuz-prod as the fence assumes"
  }

  # The inline size limit is a role's aggregate (zuz-iam-scope + the pipeline guard + this fence); an estimate from the same statements,
  # arrays kept (the provider writes a one-element list as a string), 250 characters kept free.
  assert {
    condition = (
      length(replace(jsonencode({ Version = "2012-10-17", Statement = [for s in data.aws_iam_policy_document.legacy_fence.statement : merge({ Sid = s.sid, Effect = s.effect, Action = tolist(s.actions) }, { for k, v in { Resource = (s.resources == null ? tolist([]) : tolist(s.resources)), NotResource = (s.not_resources == null ? tolist([]) : tolist(s.not_resources)) } : k => v if length(v) > 0 })] }), "/\\s/", "")) +
      length(replace(aws_iam_role_policy.deploy_pipeline_guard.policy, "/\\s/", "")) +
      length(replace(jsonencode({ Version = "2012-10-17", Statement = [for s in data.aws_iam_policy_document.deploy_iam.statement : merge({ Sid = s.sid, Effect = s.effect, Action = tolist(s.actions), Resource = tolist(s.resources) }, length(s.condition) == 0 ? {} : { Condition = { for c in s.condition : c.test => { (c.variable) = tolist(c.values) } } })] }), "/\\s/", ""))
    ) <= 10240 - 250
    error_message = "zuz-iam-scope, zuz-prod-pipeline-guard and zuz-prod-legacy-fence together stay under IAM's 10,240-character inline limit with 250 to spare"
  }
}

run "fence_follows_the_inputs" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    account_id = "777777777777"
    domain     = "mail.example.org"
  }

  plan_options {
    target = [aws_iam_role_policy.deploy_legacy_fence]
  }

  assert {
    condition = alltrue([for s in data.aws_iam_policy_document.legacy_fence.statement : alltrue([
      for r in(s.not_resources == null ? tolist([]) : tolist(s.not_resources)) : !strcontains(r, "111111111111") && (startswith(r, "arn:aws:s3:::") || strcontains(r, ":*:777777777777:"))
    ])])
    error_message = "the account in every pattern is var.account_id"
  }

  assert {
    condition     = contains(one([for s in data.aws_iam_policy_document.legacy_fence.statement : s.not_resources if s.sid == "LegacySesManage"]), "arn:aws:ses:*:777777777777:identity/mail.example.org")
    error_message = "the SES identity is var.domain"
  }
}

# ---- the model: the rendering of the structure asserted above, then broken versions ---------------------------------------------

# The policy the AWS provider renders from the statements run.fence_plan exposes (Sid, Deny, Action, NotResource).
run "model_faithful_rendering" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version   = "2012-10-17"
      Statement = [for s in run.fence_plan.legacy_fence_statements : merge({ Sid = s.sid, Effect = "Deny", Action = s.actions }, { for k, v in { Resource = try(s.resources, []), NotResource = try(s.not_resources, []) } : k => v if length(v) > 0 })]
    })
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "every probe gets its expected verdict (wrong: ${join(", ", output.mismatches)})"
  }

  assert {
    condition     = output.probe_count == 95
    error_message = "the probe set is the one this file lists (95)"
  }

  # Each legacy probe is refused by the statement of its own service, and by that one alone.
  assert {
    condition = alltrue([
      for probe, by in output.refused_by : length(by) == 1 && by[0] == {
        s3  = "LegacyS3", rds = "LegacyRds", es = "LegacyElasticsearch", lambda = "LegacyLambda", dynamodb = "LegacyDynamoDb", secrets = "LegacySecrets",
        ssm = "LegacyParameters", logs = "LegacyLogs", ses = "LegacySesManage", sms = "LegacySmsManage",
      }[split("_", probe)[0]] if strcontains(probe, "_legacy_")
    ])
    error_message = "a legacy probe is refused by its own service's statement"
  }

  # The size the model measures (white space not counted, one-element lists kept as lists: the provider's rendering is a little smaller).
  assert {
    condition     = output.policy_size <= 3600
    error_message = "the fence is ${output.policy_size} characters; keep it at 3,600 or fewer (fence_plan asserts the aggregate of the role's three inline policies)"
  }
}

# A fence whose S3 statement denies every bucket (`arn:<partition>:s3:::*` as the Resource, no ZuZ carve-out) would deny ZuZ's own
# buckets: the ZuZ S3 probes catch it.
run "model_broken_s3_denies_every_bucket" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = concat(
        [for s in run.fence_plan.legacy_fence_statements : { Sid = s.sid, Effect = "Deny", Action = s.actions, Resource = ["arn:aws:s3:::*"] } if s.sid == "LegacyS3"],
        [for s in run.fence_plan.legacy_fence_statements : merge({ Sid = s.sid, Effect = "Deny", Action = s.actions }, { for k, v in { Resource = try(s.resources, []), NotResource = try(s.not_resources, []) } : k => v if length(v) > 0 }) if s.sid != "LegacyS3"],
      )
    })
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["zuz_s3_logs_bucket_create", "zuz_s3_logs_bucket_lifecycle", "zuz_s3_logs_bucket_list", "zuz_s3_logs_bucket_policy", "zuz_s3_web_object_read", "zuz_s3_web_object_write"])
    error_message = "exactly the ZuZ bucket probes are denied (got: ${join(", ", output.mismatches)})"
  }
}

# A fence missing its RDS statement leaves the MariaDB instance and its snapshots open.
run "model_broken_without_the_rds_statement" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version   = "2012-10-17"
      Statement = [for s in run.fence_plan.legacy_fence_statements : merge({ Sid = s.sid, Effect = "Deny", Action = s.actions }, { for k, v in { Resource = try(s.resources, []), NotResource = try(s.not_resources, []) } : k => v if length(v) > 0 }) if s.sid != "LegacyRds"]
    })
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["rds_legacy_apply_maintenance", "rds_legacy_iam_login", "rds_legacy_mariadb_delete", "rds_legacy_mariadb_modify", "rds_legacy_mariadb_snapshot_delete", "rds_legacy_mariadb_snapshot_restore", "rds_legacy_reset_parameter_group", "rds_legacy_snapshot_copy_out"])
    error_message = "exactly the MariaDB probes are allowed (got: ${join(", ", output.mismatches)})"
  }
}

# A fence that denies only writes (no Get, List or Describe-class action) lets the legacy data be read.
run "model_broken_denies_only_writes" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version   = "2012-10-17"
      Statement = [for s in run.fence_plan.legacy_fence_statements : merge({ Sid = s.sid, Effect = "Deny", Action = [for a in s.actions : a if !strcontains(a, ":Get") && !strcontains(a, ":List") && !strcontains(a, ":Filter") && !strcontains(a, ":Start") && !strcontains(a, ":Unmask") && !strcontains(a, ":Download") && !strcontains(a, ":Describe")] }, { for k, v in { Resource = try(s.resources, []), NotResource = try(s.not_resources, []) } : k => v if length(v) > 0 })]
    })
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["logs_legacy_lambda_group_read", "s3_legacy_state_bucket_list", "s3_legacy_state_object_read", "secrets_legacy_read", "ssm_legacy_read"])
    error_message = "exactly the legacy read probes are allowed (got: ${join(", ", output.mismatches)})"
  }
}

# A log-group carve-out of /aws/* would hand every legacy Lambda's and RDS's log group to the deploy role.
run "model_broken_log_group_pattern_of_aws" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version   = "2012-10-17"
      Statement = [for s in run.fence_plan.legacy_fence_statements : merge({ Sid = s.sid, Effect = "Deny", Action = s.actions }, s.sid == "LegacyLogs" ? { NotResource = concat(s.not_resources, ["arn:aws:logs:*:111111111111:log-group:/aws/*"]) } : { for k, v in { Resource = try(s.resources, []), NotResource = try(s.not_resources, []) } : k => v if length(v) > 0 })]
    })
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["logs_legacy_lambda_group_delete", "logs_legacy_lambda_group_read", "logs_legacy_rds_group_delete", "logs_legacy_rds_group_retention", "logs_legacy_transformer"])
    error_message = "exactly the legacy /aws/lambda and /aws/rds log-group probes are allowed (got: ${join(", ", output.mismatches)})"
  }
}

# Dropping the actions added in review (SES v1 Set*/Verify*, RDS maintenance/Reset*/IAM login, secret replication and rotation
# cancel, log account/index policies and transformers) is caught by exactly the probes for them.
run "model_broken_without_the_review_actions" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version   = "2012-10-17"
      Statement = [for s in run.fence_plan.legacy_fence_statements : merge({ Sid = s.sid, Effect = "Deny", Action = [for a in s.actions : a if !contains(["ses:Set*", "ses:Verify*", "rds:ApplyPendingMaintenanceAction", "rds:Reset*", "rds-db:connect", "secretsmanager:RemoveRegionsFromReplication", "secretsmanager:StopReplicationToReplica", "secretsmanager:CancelRotateSecret", "logs:PutT*", "logs:PutAccountPolicy", "logs:PutIndexPolicy"], a)] }, { for k, v in { Resource = try(s.resources, []), NotResource = try(s.not_resources, []) } : k => v if length(v) > 0 })]
    })
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["logs_legacy_account_policy", "logs_legacy_index_policy", "logs_legacy_transformer", "rds_legacy_apply_maintenance", "rds_legacy_iam_login", "rds_legacy_reset_parameter_group", "secrets_legacy_cancel_rotation", "secrets_legacy_remove_replica_region", "secrets_legacy_stop_replica", "ses_legacy_active_rule_set", "ses_legacy_set_notification_topic", "ses_legacy_verify_domain"])
    error_message = "exactly the probes of the actions added in review are allowed (got: ${join(", ", output.mismatches)})"
  }
}

# A ZuZ-name carve-out on the three services ZuZ does not use would let lambda:CreateFunction on a zuz-* name through (a bypass until
# T-1314's boundary): the zuz-named probes catch it.
run "model_broken_zuz_carve_out_on_unused_services" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version   = "2012-10-17"
      Statement = [for s in run.fence_plan.legacy_fence_statements : { Sid = s.sid, Effect = "Deny", Action = s.actions, NotResource = try(s.not_resources, ["arn:aws:lambda:*:111111111111:function:zuz-*", "arn:aws:dynamodb:*:111111111111:table/zuz-*", "arn:aws:es:*:111111111111:domain/zuz-*"]) }]
    })
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["dynamodb_create_even_zuz_named", "es_create_even_zuz_named", "lambda_create_even_zuz_named"])
    error_message = "exactly the probes that a carve-out would let through are allowed (got: ${join(", ", output.mismatches)})"
  }
}

# A statement the model cannot judge (a Condition) is never read as "allowed": every probe is a mismatch.
run "model_does_not_judge_what_it_does_not_know" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version   = "2012-10-17"
      Statement = [{ Sid = "Conditional", Effect = "Deny", Action = "s3:*", NotResource = "arn:aws:s3:::zuz-*", Condition = { Bool = { "aws:SecureTransport" = "false" } } }]
    })
  }

  assert {
    condition     = length(output.mismatches) == output.probe_count
    error_message = "an unmodelled statement judges no probe"
  }
}

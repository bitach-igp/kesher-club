# Checks for prod's break-glass trust (T-1297). AWS documents that federated (Identity Center) sessions carry no aws:MultiFactorAuthPresent,
# so the trust does not ask for it: it names the club-shared permission-set roles by aws:PrincipalArn, requires a break-glass-* session
# name, keeps sessions at one hour, and every AssumeRole of zuz-break-glass pages. A principal inside the prod account is refused at plan
# time. Mock providers only: nothing reaches AWS.

mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111" }
  }
  mock_data "aws_region" {
    defaults = { name = "us-east-1" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_iam_group" {
    defaults = { users = [] }
  }
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111", id = "zuz-prod-pipeline-artifacts-111111111111" }
  }
  mock_resource "aws_iam_policy" {
    defaults = { arn = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-guard" }
  }
  mock_resource "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf" }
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

run "trust_names_the_roles_and_drops_the_mfa_key" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    break_glass_principal_arns = ["arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_ZuzAdmin_0123456789abcdef"]
    account_id                 = "111111111111"
    region                     = "us-east-1"
    shared_account_id          = "222222222222"
    hosted_zone_id             = "Z0000000000000000000"
    ecr_registry               = "222222222222.dkr.ecr.us-east-1.amazonaws.com"
    image_tag                  = "sha-abc123abc123"
    image_digests              = { api = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", worker = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", admin = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd", migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }
    locked_backup_vault_arn    = "arn:aws:backup:eu-central-1:222222222222:backup-vault:zuz-locked"
    temporal_address           = "temporal.zuz.internal:7233"
    temporal_namespace         = "zuz"
    admin_oidc_issuer          = "https://identitycenter.example/oidc"
    admin_oidc_client_id       = "zuz-admin"
    admin_oidc_jwks_url        = "https://identitycenter.example/oidc/keys"
    pager_endpoint             = "https://events.pager.example/integration/test/enqueue"
  }

  plan_options {
    target = [
      terraform_data.break_glass_principals, aws_iam_role.break_glass, aws_cloudwatch_event_rule.break_glass_assumed,
      aws_cloudwatch_event_target.break_glass_assumed,
    ]
  }

  assert {
    condition     = length(data.aws_iam_policy_document.break_glass_trust[0].statement) == 1 && coalesce(one(data.aws_iam_policy_document.break_glass_trust[0].statement).effect, "Allow") == "Allow" && toset(one(data.aws_iam_policy_document.break_glass_trust[0].statement).actions) == toset(["sts:AssumeRole"])
    error_message = "the trust is one Allow of sts:AssumeRole"
  }

  assert {
    condition     = toset([for c in one(data.aws_iam_policy_document.break_glass_trust[0].statement).condition : c.variable]) == toset(["aws:PrincipalArn", "sts:RoleSessionName"])
    error_message = "the trust keeps no aws:MultiFactorAuthPresent (an Identity Center session never carries it) and conditions on the principal ARN and the session name alone"
  }

  assert {
    condition     = one([for c in one(data.aws_iam_policy_document.break_glass_trust[0].statement).condition : c if c.variable == "aws:PrincipalArn"]).test == "ArnEquals" && toset(one([for c in one(data.aws_iam_policy_document.break_glass_trust[0].statement).condition : c if c.variable == "aws:PrincipalArn"]).values) == toset(var.break_glass_principal_arns)
    error_message = "aws:PrincipalArn matches exactly the principals of var.break_glass_principal_arns"
  }

  assert {
    condition     = one([for c in one(data.aws_iam_policy_document.break_glass_trust[0].statement).condition : c if c.variable == "sts:RoleSessionName"]).test == "StringLike" && toset(one([for c in one(data.aws_iam_policy_document.break_glass_trust[0].statement).condition : c if c.variable == "sts:RoleSessionName"]).values) == toset(["break-glass-*"])
    error_message = "the session name must match break-glass-*"
  }

  assert {
    condition     = toset(one(one(data.aws_iam_policy_document.break_glass_trust[0].statement).principals).identifiers) == toset(var.break_glass_principal_arns)
    error_message = "the principals are the variable's role ARNs, nothing hardcoded"
  }

  assert {
    condition     = aws_iam_role.break_glass[0].max_session_duration <= 3600
    error_message = "a break-glass session is one hour at most"
  }

  assert {
    condition     = jsondecode(aws_cloudwatch_event_rule.break_glass_assumed[0].event_pattern).detail.eventName == ["AssumeRole"] && jsondecode(aws_cloudwatch_event_rule.break_glass_assumed[0].event_pattern).detail.eventSource == ["sts.amazonaws.com"]
    error_message = "the alarm matches every sts AssumeRole"
  }

  assert {
    condition     = strcontains(file("envs/prod/main.tf"), "module.alarms.pages_topic_arn") && aws_cloudwatch_event_target.break_glass_assumed[0].target_id == "pages"
    error_message = "the alarm pages through the alarms module's pages topic"
  }
}

run "principal_inside_the_prod_account_is_refused" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    break_glass_principal_arns = ["arn:aws:iam::111111111111:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_ZuzAdmin_0123456789abcdef"]
    account_id                 = "111111111111"
    region                     = "us-east-1"
    shared_account_id          = "222222222222"
    hosted_zone_id             = "Z0000000000000000000"
    ecr_registry               = "222222222222.dkr.ecr.us-east-1.amazonaws.com"
    image_tag                  = "sha-abc123abc123"
    image_digests              = { api = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", worker = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", admin = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd", migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }
    locked_backup_vault_arn    = "arn:aws:backup:eu-central-1:222222222222:backup-vault:zuz-locked"
    temporal_address           = "temporal.zuz.internal:7233"
    temporal_namespace         = "zuz"
    admin_oidc_issuer          = "https://identitycenter.example/oidc"
    admin_oidc_client_id       = "zuz-admin"
    admin_oidc_jwks_url        = "https://identitycenter.example/oidc/keys"
    pager_endpoint             = "https://events.pager.example/integration/test/enqueue"
  }

  plan_options {
    target = [
      terraform_data.break_glass_principals, aws_iam_role.break_glass, aws_cloudwatch_event_rule.break_glass_assumed,
      aws_cloudwatch_event_target.break_glass_assumed,
    ]
  }

  expect_failures = [terraform_data.break_glass_principals]
}

run "principal_that_is_not_a_role_is_refused" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    break_glass_principal_arns = ["arn:aws:iam::222222222222:user/alice"]
    account_id                 = "111111111111"
    region                     = "us-east-1"
    shared_account_id          = "222222222222"
    hosted_zone_id             = "Z0000000000000000000"
    ecr_registry               = "222222222222.dkr.ecr.us-east-1.amazonaws.com"
    image_tag                  = "sha-abc123abc123"
    image_digests              = { api = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", worker = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", admin = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd", migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }
    locked_backup_vault_arn    = "arn:aws:backup:eu-central-1:222222222222:backup-vault:zuz-locked"
    temporal_address           = "temporal.zuz.internal:7233"
    temporal_namespace         = "zuz"
    admin_oidc_issuer          = "https://identitycenter.example/oidc"
    admin_oidc_client_id       = "zuz-admin"
    admin_oidc_jwks_url        = "https://identitycenter.example/oidc/keys"
    pager_endpoint             = "https://events.pager.example/integration/test/enqueue"
  }

  plan_options {
    target = [
      terraform_data.break_glass_principals, aws_iam_role.break_glass, aws_cloudwatch_event_rule.break_glass_assumed,
      aws_cloudwatch_event_target.break_glass_assumed,
    ]
  }

  expect_failures = [terraform_data.break_glass_principals]
}

run "wildcard_principal_is_refused" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    break_glass_principal_arns = ["*"]
    account_id                 = "111111111111"
    region                     = "us-east-1"
    shared_account_id          = "222222222222"
    hosted_zone_id             = "Z0000000000000000000"
    ecr_registry               = "222222222222.dkr.ecr.us-east-1.amazonaws.com"
    image_tag                  = "sha-abc123abc123"
    image_digests              = { api = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", worker = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", admin = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd", migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }
    locked_backup_vault_arn    = "arn:aws:backup:eu-central-1:222222222222:backup-vault:zuz-locked"
    temporal_address           = "temporal.zuz.internal:7233"
    temporal_namespace         = "zuz"
    admin_oidc_issuer          = "https://identitycenter.example/oidc"
    admin_oidc_client_id       = "zuz-admin"
    admin_oidc_jwks_url        = "https://identitycenter.example/oidc/keys"
    pager_endpoint             = "https://events.pager.example/integration/test/enqueue"
  }

  plan_options {
    target = [
      terraform_data.break_glass_principals, aws_iam_role.break_glass, aws_cloudwatch_event_rule.break_glass_assumed,
      aws_cloudwatch_event_target.break_glass_assumed,
    ]
  }

  expect_failures = [terraform_data.break_glass_principals]
}

run "empty_list_creates_no_role" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    break_glass_principal_arns = []
    account_id                 = "111111111111"
    region                     = "us-east-1"
    shared_account_id          = "222222222222"
    hosted_zone_id             = "Z0000000000000000000"
    ecr_registry               = "222222222222.dkr.ecr.us-east-1.amazonaws.com"
    image_tag                  = "sha-abc123abc123"
    image_digests              = { api = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", worker = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", admin = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd", migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }
    locked_backup_vault_arn    = "arn:aws:backup:eu-central-1:222222222222:backup-vault:zuz-locked"
    temporal_address           = "temporal.zuz.internal:7233"
    temporal_namespace         = "zuz"
    admin_oidc_issuer          = "https://identitycenter.example/oidc"
    admin_oidc_client_id       = "zuz-admin"
    admin_oidc_jwks_url        = "https://identitycenter.example/oidc/keys"
    pager_endpoint             = "https://events.pager.example/integration/test/enqueue"
  }

  plan_options {
    target = [
      terraform_data.break_glass_principals, aws_iam_role.break_glass, aws_cloudwatch_event_rule.break_glass_assumed,
      aws_cloudwatch_event_target.break_glass_assumed,
    ]
  }

  assert {
    condition     = length(aws_iam_role.break_glass) == 0 && length(aws_cloudwatch_event_rule.break_glass_assumed) == 0
    error_message = "no principals, no role and no alarm"
  }
}

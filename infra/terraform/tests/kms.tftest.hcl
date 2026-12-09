# Plan-mode checks for modules/kms: the CloudFront Origin Access Control statement (T-0048) and the cross-account narrowing (T-1343).

mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
}

variables {
  name        = "zuz-test-s3"
  description = "test"
}

run "no_cloudfront_by_default" {
  command = plan

  module {
    source = "./modules/kms"
  }

  assert {
    condition     = length([for s in data.aws_iam_policy_document.key.statement : s if s.sid == "CloudFrontOriginAccessControl"]) == 0
    error_message = "CloudFront gets nothing unless a distribution is named"
  }
}

run "named_distribution_may_decrypt_only_through_its_arn" {
  command = plan

  module {
    source = "./modules/kms"
  }

  variables {
    cloudfront_distribution_arns = ["arn:aws:cloudfront::111111111111:distribution/E000000000000"]
  }

  assert {
    condition     = length([for s in data.aws_iam_policy_document.key.statement : s if s.sid == "CloudFrontOriginAccessControl"]) == 1
    error_message = "one CloudFront statement"
  }

  assert {
    condition = alltrue([for s in data.aws_iam_policy_document.key.statement : (
      toset(s.actions) == toset(["kms:Decrypt", "kms:GenerateDataKey*"]) &&
      toset(one(s.principals).identifiers) == toset(["cloudfront.amazonaws.com"]) &&
      one(s.condition).variable == "AWS:SourceArn" && toset(one(s.condition).values) == toset(["arn:aws:cloudfront::111111111111:distribution/E000000000000"])
    ) if s.sid == "CloudFrontOriginAccessControl"])
    error_message = "decrypt and data-key only, for the CloudFront service, conditioned on the distribution ARN"
  }
}

# T-1341: the accounts a key names are readable per module, so an env's test can assert each key apart.
run "cross_account_ids_output_is_empty_when_unset" {
  command = plan

  module {
    source = "./modules/kms"
  }

  assert {
    condition     = length(output.cross_account_ids) == 0
    error_message = "a key shared with no account outputs an empty list"
  }
}

run "cross_account_ids_output_equals_the_input" {
  command = plan

  module {
    source = "./modules/kms"
  }

  variables {
    cross_account_ids = ["222222222222"]
  }

  assert {
    condition     = toset(output.cross_account_ids) == toset(["222222222222"]) && length(output.cross_account_ids) == 1
    error_message = "the output names exactly the accounts given"
  }
}

# T-1343: the cross-account statement narrows behind cross_account_narrow (default false).
run "narrow_off_renders_the_broad_statement_unchanged" {
  command = plan

  module {
    source = "./modules/kms"
  }

  variables {
    cross_account_ids = ["222222222222"]
  }

  assert {
    condition     = [for s in data.aws_iam_policy_document.key.statement : s.sid if startswith(s.sid, "CrossAccount")] == ["CrossAccountBackupCopy"]
    error_message = "off: one CrossAccountBackupCopy statement and no grant statement"
  }

  assert {
    condition = alltrue([for s in data.aws_iam_policy_document.key.statement : (
      toset(s.actions) == toset(["kms:Decrypt", "kms:DescribeKey", "kms:CreateGrant", "kms:ReEncrypt*", "kms:GenerateDataKey*"]) && length(s.actions) == 5 &&
      length(s.condition) == 0 && toset(one(s.principals).identifiers) == toset(["arn:aws:iam::222222222222:root"])
    ) if s.sid == "CrossAccountBackupCopy"])
    error_message = "off: T-1331's five actions, no condition, the account's root alone"
  }

  assert {
    condition     = length(output.cross_account_via_services) == 0
    error_message = "off: the via-services output is empty"
  }
}

run "narrow_off_ignores_via_services_values" {
  command = plan

  module {
    source = "./modules/kms"
  }

  variables {
    cross_account_ids          = ["222222222222"]
    cross_account_via_services = ["backup.eu-central-1.amazonaws.com"]
  }

  assert {
    condition     = alltrue([for s in data.aws_iam_policy_document.key.statement : length(s.condition) == 0 if s.sid == "CrossAccountBackupCopy"]) && length(output.cross_account_via_services) == 0
    error_message = "off: values given but not narrowed change nothing and the output stays empty"
  }
}

run "narrow_on_renders_viaservice_and_grant_statements" {
  command = plan

  module {
    source = "./modules/kms"
  }

  variables {
    cross_account_ids          = ["222222222222"]
    cross_account_narrow       = true
    cross_account_via_services = ["backup.eu-central-1.amazonaws.com", "rds.eu-central-1.amazonaws.com"]
  }

  assert {
    condition     = toset([for s in data.aws_iam_policy_document.key.statement : s.sid if startswith(s.sid, "CrossAccount")]) == toset(["CrossAccountBackupCopy", "CrossAccountBackupGrant"]) && length([for s in data.aws_iam_policy_document.key.statement : s if startswith(s.sid, "CrossAccount")]) == 2
    error_message = "on: exactly the copy statement and the grant statement"
  }

  assert {
    condition = alltrue([for s in data.aws_iam_policy_document.key.statement : (
      toset(s.actions) == toset(["kms:Decrypt", "kms:DescribeKey", "kms:ReEncrypt*", "kms:GenerateDataKey*"]) && length(s.actions) == 4 &&
      length(s.condition) == 1 &&
      one(s.condition).test == "StringEquals" && one(s.condition).variable == "kms:ViaService" &&
      toset(one(s.condition).values) == toset(["backup.eu-central-1.amazonaws.com", "rds.eu-central-1.amazonaws.com"]) &&
      toset(one(s.principals).identifiers) == toset(["arn:aws:iam::222222222222:root"])
    ) if s.sid == "CrossAccountBackupCopy"])
    error_message = "on: the decrypt family alone (no CreateGrant), one StringEquals kms:ViaService condition with exactly the given values, for the account's root alone"
  }

  assert {
    condition = alltrue([for s in data.aws_iam_policy_document.key.statement : (
      toset(s.actions) == toset(["kms:CreateGrant"]) && length(s.actions) == 1 &&
      length(s.condition) == 1 &&
      one(s.condition).test == "Bool" && one(s.condition).variable == "kms:GrantIsForAWSResource" && toset(one(s.condition).values) == toset(["true"]) && length(one(s.condition).values) == 1 &&
      toset(one(s.principals).identifiers) == toset(["arn:aws:iam::222222222222:root"])
    ) if s.sid == "CrossAccountBackupGrant"])
    error_message = "on: CreateGrant alone, one Bool kms:GrantIsForAWSResource = true condition, for the account's root alone"
  }

  assert {
    condition     = toset(output.cross_account_via_services) == toset(["backup.eu-central-1.amazonaws.com", "rds.eu-central-1.amazonaws.com"]) && length(output.cross_account_via_services) == 2
    error_message = "on: the output is the input"
  }
}

run "narrow_on_without_via_services_is_refused" {
  command = plan

  module {
    source = "./modules/kms"
  }

  variables {
    cross_account_ids    = ["222222222222"]
    cross_account_narrow = true
  }

  expect_failures = [aws_kms_key.this]
}

run "via_service_outside_backup_and_rds_is_refused" {
  command = plan

  module {
    source = "./modules/kms"
  }

  variables {
    cross_account_ids          = ["222222222222"]
    cross_account_narrow       = true
    cross_account_via_services = ["s3.eu-central-1.amazonaws.com"]
  }

  expect_failures = [var.cross_account_via_services]
}

run "via_service_without_the_amazonaws_suffix_is_refused" {
  command = plan

  module {
    source = "./modules/kms"
  }

  variables {
    cross_account_ids          = ["222222222222"]
    cross_account_narrow       = true
    cross_account_via_services = ["rds.eu-central-1"]
  }

  expect_failures = [var.cross_account_via_services]
}

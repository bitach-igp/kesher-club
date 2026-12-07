# GitHub Actions OIDC trust: one identity provider and TWO CI roles (T-0070). No long-lived access keys
# exist anywhere in the platform.
#
#   zuz-github-ci       (var.role_name)       subjects: main, pull_request, environment:staging.
#                          Pushes images to the listed ECR repositories, manages records in the listed hosted zones,
#                          reads/writes the staging and preview Terraform state and assumes ONLY the staging deploy role.
#   zuz-github-ci-prod  (var.prod_role_name)  subject: environment:prod and nothing else.
#                          Reads/writes prod's Terraform state, manages records in the listed hosted zones and assumes the
#                          prod deploy role (and staging's, which the prod gate reads).
#
#   zuz-github-plan     (var.plan_role_name)  subject: pull_request and nothing else (T-0094). Read-only: reads staging's state object
#                          (no write, no lock-table write), assumes ONLY staging's zuz-plan (ReadOnlyAccess with data reads denied) and
#                          reads the listed hosted zones. A pull request's code runs with it, so these permissions are the main control.
#
# The prod role's subject is the GitHub environment `prod`, so AWS only issues its credentials to a job that
# passed the environment's protection rules (required reviewers, wait timer, deployment branches). A pull request, a
# push to main or a job on any other environment cannot assume it, and the non-prod role has no path to a prod role.

data "aws_partition" "current" {}

locals {
  # The state lock table's LockID is "<bucket>/<key>" (and "<bucket>/<key>-md5" for the digest), which dynamodb:LeadingKeys can scope.
  state_bucket_name = replace(var.state_bucket_arn, "/^arn:[^:]*:s3:::/", "")
  # The prod deploy role is the one the non-prod role must never list; the prod role gets it and staging's (the prod gate).
  prod_assumable_role_arns = distinct(concat([var.prod_deploy_role_arn], var.assumable_role_arns))
  # Names the non-prod role may change in the shared zone: the staging domain and everything under it (preview hostnames, ACM validation).
  staging_record_names = [var.staging_domain, "*.${var.staging_domain}"]

  # Fixed here, not a variable: nothing a caller passes can widen who reaches prod.
  prod_subject = "repo:${var.github_repository}:environment:prod"
  # Fixed here too: the plan role is for pull requests alone, and adding it widens no other role's trust.
  plan_subject = "repo:${var.github_repository}:pull_request"
}

resource "aws_iam_openid_connect_provider" "github" {
  url             = "https://token.actions.githubusercontent.com"
  client_id_list  = ["sts.amazonaws.com"]
  thumbprint_list = var.thumbprints
  tags            = var.tags
}

# Exact matches only (no wildcard), so a subject cannot be widened by a pattern.
data "aws_iam_policy_document" "trust" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = [for s in var.allowed_subjects : "repo:${var.github_repository}:${s}"]
    }
  }
}

data "aws_iam_policy_document" "trust_prod" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = [local.prod_subject]
    }
  }
}

resource "aws_iam_role" "ci" {
  name                 = var.role_name
  assume_role_policy   = data.aws_iam_policy_document.trust.json
  max_session_duration = 3600
  tags                 = var.tags
}

resource "aws_iam_role" "ci_prod" {
  name                 = var.prod_role_name
  assume_role_policy   = data.aws_iam_policy_document.trust_prod.json
  max_session_duration = 3600
  tags                 = var.tags

  lifecycle {
    precondition {
      condition     = var.prod_role_name != var.role_name
      error_message = "prod_role_name must differ from role_name: prod gets its own role (T-0070)."
    }
  }
}

data "aws_iam_policy_document" "ci" {
  statement {
    sid = "EcrPush"
    actions = [
      "ecr:BatchCheckLayerAvailability",
      "ecr:BatchGetImage",
      "ecr:CompleteLayerUpload",
      "ecr:DescribeImageScanFindings",
      "ecr:DescribeImages",
      "ecr:DescribeRepositories",
      "ecr:GetDownloadUrlForLayer",
      "ecr:InitiateLayerUpload",
      "ecr:ListImages",
      "ecr:PutImage",
      "ecr:UploadLayerPart",
    ]
    resources = var.ecr_repository_arns
  }

  # GetAuthorizationToken is account-scoped and only accepts "*" as a resource.
  #tfsec:ignore:aws-iam-no-policy-wildcards
  statement {
    sid       = "EcrLogin"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  # The release's scan gate reads the enhanced (Amazon Inspector) findings for an image (T-0049). ListFindings
  # is account-scoped and filters by repository in the request, so it only accepts "*" as a resource.
  #tfsec:ignore:aws-iam-no-policy-wildcards
  statement {
    sid       = "InspectorReadFindings"
    actions   = ["inspector2:ListFindings"]
    resources = ["*"]
  }

  # Reads the registry's scan type so the gate refuses to pass when scanning is not enhanced (T-0049). Account-scoped.
  #tfsec:ignore:aws-iam-no-policy-wildcards
  statement {
    sid       = "EcrRegistryScanningRead"
    actions   = ["ecr:GetRegistryScanningConfiguration"]
    resources = ["*"]
  }

  # Staging's deploy role only: the variable's validation refuses prod's deploy role (T-0070).
  statement {
    sid       = "AssumeDeployRoles"
    actions   = ["sts:AssumeRole", "sts:TagSession"]
    resources = var.assumable_role_arns
  }

  statement {
    sid = "TerraformStateBucket"
    actions = [
      "s3:ListBucket",
      "s3:GetBucketVersioning",
    ]
    resources = [var.state_bucket_arn]
    # Listing is limited to the role's own keys (a request with no prefix, such as a missing-object lookup, carries no key to refuse).
    condition {
      test     = "ForAllValues:StringLike"
      variable = "s3:prefix"
      values   = concat([for k in var.state_object_keys : "${k}*"], ["env:/*"])
    }
  }

  # Only the keys this role's jobs use: staging's state and the previews' (preview/pr-*.tfstate). Prod's state object is
  # not reachable from a pull request or from main (T-0070); the prod role below has it.
  #tfsec:ignore:aws-iam-no-policy-wildcards
  statement {
    sid       = "TerraformStateObjects"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = [for k in var.state_object_keys : "${var.state_bucket_arn}/${k}"]
  }

  # Lock items are keyed "<bucket>/<key>" (and "<bucket>/<key>-md5"): the role may touch only its own states' items.
  statement {
    sid       = "TerraformStateLock"
    actions   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:DescribeTable"]
    resources = [var.state_lock_table_arn]
    condition {
      test     = "ForAllValues:StringLike"
      variable = "dynamodb:LeadingKeys"
      values   = [for k in var.state_object_keys : "${local.state_bucket_name}/${k}*"]
    }
  }

  statement {
    sid       = "TerraformStateKey"
    actions   = ["kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey", "kms:DescribeKey"]
    resources = [var.state_kms_key_arn]
  }

  dynamic "statement" {
    for_each = length(var.hosted_zone_arns) > 0 ? [1] : []
    content {
      sid       = "Route53Records"
      actions   = ["route53:ChangeResourceRecordSets", "route53:ListResourceRecordSets", "route53:GetHostedZone"]
      resources = var.hosted_zone_arns
      # Only staging's and the previews' names: a pull request cannot repoint prod's api/app/webhooks records or MX/CAA, nor get a
      # certificate validated for them (T-0070). The condition applies to ChangeResourceRecordSets; the read actions carry no names.
      condition {
        test     = "ForAllValues:StringLike"
        variable = "route53:ChangeResourceRecordSetsNormalizedRecordNames"
        values   = local.staging_record_names
      }
    }
  }

  dynamic "statement" {
    for_each = length(var.hosted_zone_arns) > 0 ? [1] : []
    content {
      sid       = "Route53Read"
      actions   = ["route53:GetChange", "route53:ListHostedZones", "route53:ListHostedZonesByName"]
      resources = ["arn:${data.aws_partition.current.partition}:route53:::change/*"]
    }
  }
}

resource "aws_iam_role_policy" "ci" {
  name   = "${var.role_name}-permissions"
  role   = aws_iam_role.ci.id
  policy = data.aws_iam_policy_document.ci.json
}

# ---- the prod role ---------------------------------------------------------------------------------------------------

data "aws_iam_policy_document" "ci_prod" {
  statement {
    sid       = "AssumeDeployRoles"
    actions   = ["sts:AssumeRole", "sts:TagSession"]
    resources = local.prod_assumable_role_arns
  }

  statement {
    sid = "TerraformStateBucket"
    actions = [
      "s3:ListBucket",
      "s3:GetBucketVersioning",
    ]
    resources = [var.state_bucket_arn]
    # Listing is limited to the role's own keys (a request with no prefix, such as a missing-object lookup, carries no key to refuse).
    condition {
      test     = "ForAllValues:StringLike"
      variable = "s3:prefix"
      values   = concat([for k in var.prod_state_object_keys : "${k}*"], ["env:/*"])
    }
  }

  # Prod's state object only.
  statement {
    sid       = "TerraformStateObjects"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = [for k in var.prod_state_object_keys : "${var.state_bucket_arn}/${k}"]
  }

  # Lock items are keyed "<bucket>/<key>" (and "<bucket>/<key>-md5"): the role may touch only its own states' items.
  statement {
    sid       = "TerraformStateLock"
    actions   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:DescribeTable"]
    resources = [var.state_lock_table_arn]
    condition {
      test     = "ForAllValues:StringLike"
      variable = "dynamodb:LeadingKeys"
      values   = [for k in var.prod_state_object_keys : "${local.state_bucket_name}/${k}*"]
    }
  }

  statement {
    sid       = "TerraformStateKey"
    actions   = ["kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey", "kms:DescribeKey"]
    resources = [var.state_kms_key_arn]
  }

  dynamic "statement" {
    for_each = length(var.hosted_zone_arns) > 0 ? [1] : []
    content {
      sid       = "Route53Records"
      actions   = ["route53:ChangeResourceRecordSets", "route53:ListResourceRecordSets", "route53:GetHostedZone"]
      resources = var.hosted_zone_arns
    }
  }

  dynamic "statement" {
    for_each = length(var.hosted_zone_arns) > 0 ? [1] : []
    content {
      sid       = "Route53Read"
      actions   = ["route53:GetChange", "route53:ListHostedZones", "route53:ListHostedZonesByName"]
      resources = ["arn:${data.aws_partition.current.partition}:route53:::change/*"]
    }
  }
}

resource "aws_iam_role_policy" "ci_prod" {
  name   = "${var.prod_role_name}-permissions"
  role   = aws_iam_role.ci_prod.id
  policy = data.aws_iam_policy_document.ci_prod.json
}

# ---- the plan role (T-0094) ------------------------------------------------------------------------------------------
# terraform-plan.yml plans staging from a pull request with this role. It reads staging's state (GetObject, and the lock table's
# "-md5" digest item, which the S3 backend reads with every state read) and may assume staging's zuz-plan, nothing more. There is
# no PutObject, no lock write, no deploy role: a pull request that changes the workflow still cannot change staging through it.

data "aws_iam_policy_document" "trust_plan" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = [local.plan_subject]
    }
  }
}

resource "aws_iam_role" "plan" {
  name                 = var.plan_role_name
  assume_role_policy   = data.aws_iam_policy_document.trust_plan.json
  max_session_duration = 3600
  tags                 = var.tags

  lifecycle {
    precondition {
      condition     = var.plan_role_name != var.role_name && var.plan_role_name != var.prod_role_name
      error_message = "plan_role_name must differ from role_name and prod_role_name: the read-only plan role is its own role (T-0094)."
    }
  }
}

data "aws_iam_policy_document" "plan" {
  # Staging's zuz-plan only (ReadOnlyAccess with data reads denied, envs/staging).
  statement {
    sid       = "AssumeStagingPlanRole"
    actions   = ["sts:AssumeRole"]
    resources = [var.plan_assumable_role_arn]
  }

  # The S3 backend lists the workspace prefix on init; listing is limited to staging's key and the workspace prefix. A plain
  # StringLike (not ForAllValues) refuses a request without a prefix, which would otherwise list every key, prod's included.
  statement {
    sid       = "TerraformStateBucket"
    actions   = ["s3:ListBucket"]
    resources = [var.state_bucket_arn]
    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["${var.plan_state_object_key}*", "env:/*"]
    }
  }

  statement {
    sid       = "TerraformStateRead"
    actions   = ["s3:GetObject"]
    resources = ["${var.state_bucket_arn}/${var.plan_state_object_key}"]
  }

  # Read the state's digest item only (plan runs with -lock=false): no PutItem, no DeleteItem, no other key.
  statement {
    sid       = "TerraformStateDigestRead"
    actions   = ["dynamodb:GetItem"]
    resources = [var.state_lock_table_arn]
    condition {
      test     = "ForAllValues:StringEquals"
      variable = "dynamodb:LeadingKeys"
      values   = ["${local.state_bucket_name}/${var.plan_state_object_key}-md5"]
    }
  }

  statement {
    sid       = "TerraformStateKeyDecrypt"
    actions   = ["kms:Decrypt"]
    resources = [var.state_kms_key_arn]
  }

  # Staging's records live in the shared zone; refreshing them reads the zone.
  dynamic "statement" {
    for_each = length(var.hosted_zone_arns) > 0 ? [1] : []
    content {
      sid       = "Route53Read"
      actions   = ["route53:GetHostedZone", "route53:ListResourceRecordSets"]
      resources = var.hosted_zone_arns
    }
  }
}

resource "aws_iam_role_policy" "plan" {
  name   = "${var.plan_role_name}-permissions"
  role   = aws_iam_role.plan.id
  policy = data.aws_iam_policy_document.plan.json
}

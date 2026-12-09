# Customer-managed KMS key with rotation, an alias and a policy that lets named AWS service
# principals and (optionally) other accounts in the Organization use it for backup copies.

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}

data "aws_iam_policy_document" "key" {
  statement {
    sid       = "AccountAdministration"
    actions   = ["kms:*"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:${data.aws_partition.current.partition}:iam::${data.aws_caller_identity.current.account_id}:root"]
    }
  }

  dynamic "statement" {
    for_each = length(var.service_principals) > 0 ? [1] : []
    content {
      sid = "ServiceUse"
      actions = [
        "kms:Encrypt",
        "kms:Decrypt",
        "kms:ReEncrypt*",
        "kms:GenerateDataKey*",
        "kms:DescribeKey",
      ]
      resources = ["*"]
      principals {
        type        = "Service"
        identifiers = var.service_principals
      }
    }
  }

  # A CloudFront distribution reading an SSE-KMS bucket through Origin Access Control needs decrypt on the key (the bucket policy alone
  # is not enough). Scoped to the named distributions, so no other distribution can use the key.
  dynamic "statement" {
    for_each = length(var.cloudfront_distribution_arns) > 0 ? [1] : []
    content {
      sid       = "CloudFrontOriginAccessControl"
      actions   = ["kms:Decrypt", "kms:GenerateDataKey*"]
      resources = ["*"]
      principals {
        type        = "Service"
        identifiers = ["cloudfront.amazonaws.com"]
      }
      condition {
        test     = "StringEquals"
        variable = "AWS:SourceArn"
        values   = var.cloudfront_distribution_arns
      }
    }
  }

  # T-1331: the broad cross-account statement (the default, and what a rollback restores). T-1343: with cross_account_narrow it keeps the
  # decrypt family only, under kms:ViaService, and CrossAccountBackupGrant below allows CreateGrant only for AWS resources.
  #
  # Step 0 (AWS KMS condition-keys reference, docs.aws.amazon.com/kms/latest/developerguide/conditions-kms.html, read 2026-12-07):
  # kms:ViaService values have the form <service-prefix>.<region>.amazonaws.com (the table gives rds.AWS_region.amazonaws.com for
  # Amazon RDS/Aurora and backup.AWS_region.amazonaws.com for AWS Backup); the .amazonaws.com suffix is used in every partition.
  # kms:GrantIsForAWSResource covers CreateGrant, ListGrants and RevokeGrant when an integrated AWS service calls on the principal's
  # behalf (Bool kms:GrantIsForAWSResource = true on kms:CreateGrant). The page does not say which region's endpoint calls during a
  # cross-Region, cross-account copy, so the roots list backup and rds in the key's own region and in the copy destination's region.
  # The owner confirms the values from a completed copy job's CloudTrail events (kms:ViaService / invokedBy) before turning it on.
  dynamic "statement" {
    for_each = length(var.cross_account_ids) > 0 ? [1] : []
    content {
      sid = "CrossAccountBackupCopy"
      actions = var.cross_account_narrow ? [
        "kms:Decrypt",
        "kms:DescribeKey",
        "kms:ReEncrypt*",
        "kms:GenerateDataKey*",
        ] : [
        "kms:Decrypt",
        "kms:DescribeKey",
        "kms:CreateGrant",
        "kms:ReEncrypt*",
        "kms:GenerateDataKey*",
      ]
      resources = ["*"]
      principals {
        type        = "AWS"
        identifiers = [for id in var.cross_account_ids : "arn:${data.aws_partition.current.partition}:iam::${id}:root"]
      }
      dynamic "condition" {
        for_each = var.cross_account_narrow ? [1] : []
        content {
          test     = "StringEquals"
          variable = "kms:ViaService"
          values   = var.cross_account_via_services
        }
      }
    }
  }

  dynamic "statement" {
    for_each = length(var.cross_account_ids) > 0 && var.cross_account_narrow ? [1] : []
    content {
      sid       = "CrossAccountBackupGrant"
      actions   = ["kms:CreateGrant"]
      resources = ["*"]
      principals {
        type        = "AWS"
        identifiers = [for id in var.cross_account_ids : "arn:${data.aws_partition.current.partition}:iam::${id}:root"]
      }
      condition {
        test     = "Bool"
        variable = "kms:GrantIsForAWSResource"
        values   = ["true"]
      }
    }
  }
}

resource "aws_kms_key" "this" {
  description             = var.description
  deletion_window_in_days = var.deletion_window_in_days
  enable_key_rotation     = true
  multi_region            = false
  policy                  = data.aws_iam_policy_document.key.json
  tags                    = merge(var.tags, { Name = var.name })

  lifecycle {
    precondition {
      condition     = !var.cross_account_narrow || length(var.cross_account_via_services) > 0
      error_message = "cross_account_narrow needs cross_account_via_services: narrowing with no allowed endpoint would deny every copy (T-1343)."
    }
  }
}

resource "aws_kms_alias" "this" {
  name          = "alias/${var.name}"
  target_key_id = aws_kms_key.this.key_id
}

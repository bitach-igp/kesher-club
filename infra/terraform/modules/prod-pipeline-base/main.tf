# The prod pipeline's base (T-0081): its artifact store and key, the two deploy parameters, the GitHub read token and the named
# approvers. CodePipeline has no resource policy, so everything around it that can carry one does: an artifact rewritten between
# Verify and Deploy would deploy code nobody approved. The pipeline's roles (T-0084) are matched by aws:PrincipalArn conditions on
# ARNs composed from their names, never by a Principal element, so this applies before they exist (a Principal naming a missing role
# is refused). Account, region and partition come from data sources: no account id or region name is written here.

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
data "aws_region" "current" {}

locals {
  partition = data.aws_partition.current.partition
  account   = data.aws_caller_identity.current.account_id
  region    = data.aws_region.current.name

  role_arn = {
    pipeline = "arn:${local.partition}:iam::${local.account}:role/${var.pipeline_role_name}"
    verify   = "arn:${local.partition}:iam::${local.account}:role/${var.verify_role_name}"
    deploy   = "arn:${local.partition}:iam::${local.account}:role/${var.deploy_role_name}"
  }
  pipeline_role_arns = values(local.role_arn)

  pipeline_arn       = "arn:${local.partition}:codepipeline:${local.region}:${local.account}:${var.pipeline_name}"
  approve_action_arn = "${local.pipeline_arn}/Approve/Approve"
  project_names      = [var.verify_project_name, var.deploy_project_name]

  bucket_name = coalesce(var.artifact_bucket_name, "zuz-prod-pipeline-artifacts-${local.account}")

  has_group          = try(length(var.approver_iam_group_name), 0) > 0
  has_permission_set = try(length(var.approver_permission_set_name), 0) > 0
}

# --- Artifact store key ---------------------------------------------------------------------------------------------------------

data "aws_iam_policy_document" "key" {
  # The account root administers the key (a key with no administrator is unrecoverable). Its actions are listed one by one: no
  # wildcard, no kms:CreateGrant and no cryptographic action, so this statement gives no IAM principal Decrypt or GenerateDataKey.
  # kms:PutKeyPolicy stays with the root so the key stays recoverable, which means an administrator can still rewrite this policy:
  # T-0085's guard denies that to the principals it is attached to and T-0083's audit lists who could.
  statement {
    sid = "AccountRootAdministration"
    actions = [
      "kms:DescribeKey",
      "kms:GetKeyPolicy",
      "kms:GetKeyRotationStatus",
      "kms:ListGrants",
      "kms:ListKeyPolicies",
      "kms:ListKeyRotations",
      "kms:ListResourceTags",
      "kms:PutKeyPolicy",
      "kms:EnableKey",
      "kms:DisableKey",
      "kms:EnableKeyRotation",
      "kms:DisableKeyRotation",
      "kms:UpdateKeyDescription",
      "kms:CreateAlias",
      "kms:UpdateAlias",
      "kms:DeleteAlias",
      "kms:RevokeGrant",
      "kms:TagResource",
      "kms:UntagResource",
      "kms:ScheduleKeyDeletion",
      "kms:CancelKeyDeletion",
    ]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:${local.partition}:iam::${local.account}:root"]
    }
  }

  statement {
    sid       = "PipelineRolesUse"
    actions   = ["kms:Decrypt", "kms:GenerateDataKey"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:${local.partition}:iam::${local.account}:root"]
    }
    condition {
      test     = "ArnEquals"
      variable = "aws:PrincipalArn"
      values   = local.pipeline_role_arns
    }
  }
}

resource "aws_kms_key" "artifacts" {
  description             = "Zuz prod pipeline artifact store (T-0081)"
  deletion_window_in_days = 30
  enable_key_rotation     = true
  multi_region            = false
  policy                  = data.aws_iam_policy_document.key.json
  tags                    = merge(var.tags, { Name = var.kms_key_alias })
}

resource "aws_kms_alias" "artifacts" {
  name          = "alias/${var.kms_key_alias}"
  target_key_id = aws_kms_key.artifacts.key_id
}

# --- Artifact store -------------------------------------------------------------------------------------------------------------

# Object reads and writes are recorded by the pipeline's own execution history and the build logs; S3 server access logging would
# need a log bucket in this account, which the prod pipeline does not own.
#tfsec:ignore:aws-s3-enable-bucket-logging
resource "aws_s3_bucket" "artifacts" {
  bucket = local.bucket_name
  tags   = merge(var.tags, { Name = local.bucket_name })
}

resource "aws_s3_bucket_ownership_controls" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_public_access_block" "artifacts" {
  bucket                  = aws_s3_bucket.artifacts.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.artifacts.arn
    }
    bucket_key_enabled = true
  }
}

data "aws_iam_policy_document" "bucket" {
  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.artifacts.arn, "${aws_s3_bucket.artifacts.arn}/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }

  # Only the pipeline service role and the two build roles may write or delete an artifact, or change this policy, the versioning
  # that keeps every artifact version, or a lifecycle rule that could expire one. S3 always lets the account's root user put or
  # delete a bucket policy, so that is how an administrator changes this policy later (docs/setup/prod-pipeline.md).
  statement {
    sid    = "DenyWritesExceptPipelineRoles"
    effect = "Deny"
    actions = [
      "s3:PutObject",
      "s3:DeleteObject*",
      "s3:PutBucketPolicy",
      "s3:DeleteBucketPolicy",
      "s3:PutBucketVersioning",
      "s3:PutLifecycleConfiguration",
    ]
    resources = [aws_s3_bucket.artifacts.arn, "${aws_s3_bucket.artifacts.arn}/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "ArnNotEquals"
      variable = "aws:PrincipalArn"
      values   = local.pipeline_role_arns
    }
  }
}

resource "aws_s3_bucket_policy" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  policy = data.aws_iam_policy_document.bucket.json

  # After everything the policy would deny an administrator, versioning in particular.
  depends_on = [
    aws_s3_bucket_public_access_block.artifacts,
    aws_s3_bucket_versioning.artifacts,
    aws_s3_bucket_server_side_encryption_configuration.artifacts,
    aws_s3_bucket_ownership_controls.artifacts,
  ]
}

# --- Deploy parameters ----------------------------------------------------------------------------------------------------------

# Created with a placeholder; the owner puts the real values (docs/setup/prod-pipeline.md). ignore_changes keeps Terraform from
# ever writing them back, so the real values never enter its state.
resource "aws_ssm_parameter" "terraform_vars" {
  name        = var.terraform_vars_parameter
  description = "Prod TERRAFORM_VARS for the prod pipeline's deploy build; value put by the owner, not Terraform (T-0081)"
  type        = "String"
  value       = "placeholder"
  tags        = var.tags

  lifecycle {
    ignore_changes = [value]
  }
}

resource "aws_ssm_parameter" "pager_endpoint" {
  name        = var.pager_endpoint_parameter
  description = "Prod pager endpoint for the prod pipeline's deploy build; value put by the owner, not Terraform (T-0081)"
  type        = "SecureString"
  value       = "placeholder"
  tags        = var.tags

  lifecycle {
    ignore_changes = [value]
  }
}

# --- GitHub read token ----------------------------------------------------------------------------------------------------------

# No secret version here: the owner puts the token. Not on the artifact key: that key grants data keys to the pipeline roles only,
# so the owner could not put a value with it. The resource policy below confines reads to the verify build role instead.
#tfsec:ignore:aws-ssm-secret-use-customer-key
resource "aws_secretsmanager_secret" "github_token" {
  name                    = var.github_token_secret_name
  description             = "Fine-grained, read-only GitHub token for the prod pipeline's verify build; value put by the owner (T-0081)"
  recovery_window_in_days = 30
  tags                    = merge(var.tags, { Name = var.github_token_secret_name })
}

# PutResourcePolicy and DeleteResourcePolicy are not denied here (a wrong admin list would lock this policy for good); T-0085's guard
# denies them to the principals it is attached to.
data "aws_iam_policy_document" "github_token" {
  statement {
    sid       = "DenyReadExceptVerifyRole"
    effect    = "Deny"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = ["*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "ArnNotEquals"
      variable = "aws:PrincipalArn"
      values   = [local.role_arn.verify]
    }
  }

  statement {
    sid       = "DenyWriteExceptAdmins"
    effect    = "Deny"
    actions   = ["secretsmanager:PutSecretValue", "secretsmanager:UpdateSecret"]
    resources = ["*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "ArnNotLike"
      variable = "aws:PrincipalArn"
      values   = var.secret_admin_principal_arns
    }
  }
}

resource "aws_secretsmanager_secret_policy" "github_token" {
  secret_arn          = aws_secretsmanager_secret.github_token.arn
  policy              = data.aws_iam_policy_document.github_token.json
  block_public_policy = true
}

# --- Approvers ------------------------------------------------------------------------------------------------------------------

data "aws_iam_policy_document" "approver" {
  statement {
    sid       = "Approve"
    actions   = ["codepipeline:PutApprovalResult"]
    resources = [local.approve_action_arn]
  }

  statement {
    sid = "ReadPipeline"
    actions = [
      "codepipeline:GetPipeline",
      "codepipeline:GetPipelineState",
      "codepipeline:GetPipelineExecution",
      "codepipeline:ListPipelineExecutions",
    ]
    resources = [local.pipeline_arn]
  }

  statement {
    sid       = "ReadBuilds"
    actions   = ["codebuild:BatchGetBuilds"]
    resources = [for p in local.project_names : "arn:${local.partition}:codebuild:${local.region}:${local.account}:project/${p}"]
  }

  # Log streams are named per build, so the group's streams are matched with :*.
  statement {
    sid       = "ReadBuildLogs"
    actions   = ["logs:GetLogEvents", "logs:FilterLogEvents", "logs:DescribeLogStreams"]
    resources = [for p in local.project_names : "arn:${local.partition}:logs:${local.region}:${local.account}:log-group:/aws/codebuild/${p}:*"]
  }

  lifecycle {
    precondition {
      condition     = local.has_group != local.has_permission_set
      error_message = "Set exactly one of approver_iam_group_name and approver_permission_set_name."
    }
  }
}

resource "aws_iam_policy" "approver" {
  count = local.has_group ? 1 : 0

  name        = var.approver_policy_name
  description = "Approve the prod release pipeline's Approve action and read what is being approved (T-0081)"
  policy      = data.aws_iam_policy_document.approver.json
  tags        = var.tags
}

resource "aws_iam_group_policy_attachment" "approver" {
  count = local.has_group ? 1 : 0

  group      = var.approver_iam_group_name
  policy_arn = aws_iam_policy.approver[0].arn
}

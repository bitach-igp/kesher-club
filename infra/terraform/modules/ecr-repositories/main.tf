# ECR repositories (T-0075): release repositories <release_prefix>/<app> and pull-request preview repositories
# <preview_prefix>/<app>, each pushable only by the roles it names. Not yet called by any root (T-0086 wires it into envs/shared).
#
# A repository policy, not only the roles' identity policies, decides who can push: an explicit Deny also stops a later, broader
# identity grant. Every repository's policy has
#   PushOnlyByNamedRoles  Deny, principal *, of push, image delete and tag-mutability change, unless aws:PrincipalArn is one of the
#                         set's pusher roles (release: var.release_pusher_role_arns; preview: var.preview_pusher_role_arns). The roles
#                         are named in a condition, not a Principal element, so a role need not exist when the policy is created.
#   NoPolicyChangeByZuzRoles  Deny, principal *, of policy, lifecycle and mutability changes and of repository deletion, to every
#                         principal whose ARN is ArnLike var.denied_admin_principal_pattern (in club-shared role/zuz-*: every CI role,
#                         the release role included, and any zuz-* role added later), so no such role can weaken or remove the push
#                         Deny or the retention.
#   Pull                  Allow of image pull to the roots of the set's pull accounts (release: staging and prod; preview: staging
#                         only, so prod can never pull a preview image).
#
# RULE: the identity that applies the root calling this module (an administrator user or role, or a future apply role) must NEVER be
# named zuz-* (more exactly: must never match var.denied_admin_principal_pattern), or it locks itself out of the repositories it
# manages and only the account root could repair them. The admin Deny is a pattern, not a blanket deny of all but one principal, for
# that reason. Account administrators and the break-glass role can still change a repository policy (out of scope).
#
# Retention: preview repositories expire pr- tagged images 14 days after push and untagged images after 1 day. Release repositories
# have NO lifecycle policy: every released image is kept, because its digest record (T-0087) is never deleted and a rollback to it
# must still find the image (T-0088); an untagged-expiry rule would also delete the SBOM referrers release.yml attaches.

data "aws_partition" "current" {}

locals {
  partition = data.aws_partition.current.partition

  release_repository_names = { for app in var.release_apps : app => "${var.release_prefix}/${app}" }
  preview_repository_names = { for app in var.preview_apps : app => "${var.preview_prefix}/${app}" }

  push_actions = [
    "ecr:PutImage",
    "ecr:InitiateLayerUpload",
    "ecr:UploadLayerPart",
    "ecr:CompleteLayerUpload",
    "ecr:BatchDeleteImage",
    "ecr:PutImageTagMutability",
  ]

  admin_actions = [
    "ecr:SetRepositoryPolicy",
    "ecr:DeleteRepositoryPolicy",
    "ecr:DeleteRepository",
    "ecr:PutLifecyclePolicy",
    "ecr:DeleteLifecyclePolicy",
    "ecr:PutImageTagMutability",
  ]

  pull_actions = [
    "ecr:BatchGetImage",
    "ecr:GetDownloadUrlForLayer",
    "ecr:BatchCheckLayerAvailability",
  ]

  # The ArnLike pattern as one anchored regex: each `*` matches within one ARN component ([^:]*), everything else is literal.
  denied_admin_regex = format("^%s$", join("[^:]*", [
    for part in split("*", var.denied_admin_principal_pattern) : replace(part, "/([\\\\.+?()|\\[\\]{}^$])/", "\\$1")
  ]))

  # A pusher outside the pattern could change its own repository's policy, so every pusher must match it.
  release_pushers_outside_pattern = [for arn in var.release_pusher_role_arns : arn if !can(regex(local.denied_admin_regex, arn))]
  preview_pushers_outside_pattern = [for arn in var.preview_pusher_role_arns : arn if !can(regex(local.denied_admin_regex, arn))]

  sets = {
    release = {
      pushers        = var.release_pusher_role_arns
      pull_principal = [for id in var.release_pull_account_ids : "arn:${local.partition}:iam::${id}:root"]
    }
    preview = {
      pushers        = var.preview_pusher_role_arns
      pull_principal = [for id in var.preview_pull_account_ids : "arn:${local.partition}:iam::${id}:root"]
    }
  }

  preview_lifecycle_policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "Expire pull-request preview images 14 days after push"
        selection    = { tagStatus = "tagged", tagPrefixList = ["pr-"], countType = "sinceImagePushed", countUnit = "days", countNumber = 14 }
        action       = { type = "expire" }
      },
      {
        rulePriority = 2
        description  = "Expire untagged preview images after 1 day"
        selection    = { tagStatus = "untagged", countType = "sinceImagePushed", countUnit = "days", countNumber = 1 }
        action       = { type = "expire" }
      },
    ]
  })
}

resource "aws_ecr_repository" "release" {
  for_each = local.release_repository_names

  name                 = each.value
  image_tag_mutability = "IMMUTABLE"
  force_delete         = false
  tags                 = var.tags

  image_scanning_configuration {
    scan_on_push = true
  }

  encryption_configuration {
    encryption_type = "KMS"
    kms_key         = var.kms_key_arn
  }

  lifecycle {
    precondition {
      condition     = length(local.release_pushers_outside_pattern) == 0
      error_message = "Every release pusher must match denied_admin_principal_pattern, or it could change its own repository's policy: ${join(", ", local.release_pushers_outside_pattern)}"
    }
  }
}

resource "aws_ecr_repository" "preview" {
  for_each = local.preview_repository_names

  name                 = each.value
  image_tag_mutability = "IMMUTABLE"
  force_delete         = false
  tags                 = var.tags

  image_scanning_configuration {
    scan_on_push = true
  }

  encryption_configuration {
    encryption_type = "KMS"
    kms_key         = var.kms_key_arn
  }

  lifecycle {
    precondition {
      condition     = length(local.preview_pushers_outside_pattern) == 0
      error_message = "Every preview pusher must match denied_admin_principal_pattern, or it could change its own repository's policy: ${join(", ", local.preview_pushers_outside_pattern)}"
    }
  }
}

# One policy document per set: every repository of a set has the same policy.
data "aws_iam_policy_document" "repository" {
  for_each = local.sets

  statement {
    sid     = "PushOnlyByNamedRoles"
    effect  = "Deny"
    actions = local.push_actions
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "ArnNotEquals"
      variable = "aws:PrincipalArn"
      values   = each.value.pushers
    }
  }

  statement {
    sid     = "NoPolicyChangeByZuzRoles"
    effect  = "Deny"
    actions = local.admin_actions
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:PrincipalArn"
      values   = [var.denied_admin_principal_pattern]
    }
  }

  dynamic "statement" {
    for_each = length(each.value.pull_principal) > 0 ? [1] : []
    content {
      sid     = "Pull"
      effect  = "Allow"
      actions = local.pull_actions
      principals {
        type        = "AWS"
        identifiers = each.value.pull_principal
      }
    }
  }
}

resource "aws_ecr_repository_policy" "release" {
  for_each = aws_ecr_repository.release

  repository = each.value.name
  policy     = data.aws_iam_policy_document.repository["release"].json
}

resource "aws_ecr_repository_policy" "preview" {
  for_each = aws_ecr_repository.preview

  repository = each.value.name
  policy     = data.aws_iam_policy_document.repository["preview"].json
}

# Previews only: release repositories deliberately have no lifecycle policy (see the header).
resource "aws_ecr_lifecycle_policy" "preview" {
  for_each = aws_ecr_repository.preview

  repository = each.value.name
  policy     = local.preview_lifecycle_policy
}

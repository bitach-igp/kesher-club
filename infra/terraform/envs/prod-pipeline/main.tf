# The prod pipeline's root (T-0081): applied by the owner by hand, with administrator credentials in the prod account, never by the
# pipeline. Its state key (envs/prod-pipeline.tfstate) is not one the pipeline's roles may write (T-0078 keeps prod_state_object_keys
# to prod's own key), so a deploy can never change its own gate. T-0084 adds the pipeline's roles here, T-0085 the guard, T-0096 the
# pipeline itself.

locals {
  tags = {
    Project     = "zuz"
    Environment = "prod"
    Component   = "prod-pipeline"
    ManagedBy   = "terraform"
  }
}

provider "aws" {
  region              = var.region
  allowed_account_ids = [var.prod_account_id]
  default_tags {
    tags = local.tags
  }
}

module "base" {
  source = "../../modules/prod-pipeline-base"

  secret_admin_principal_arns  = var.secret_admin_principal_arns
  approver_iam_group_name      = var.approver_iam_group_name
  approver_permission_set_name = var.approver_permission_set_name
  tags                         = local.tags

  # T-0085: the guard on the legacy principals T-0083's audit lists.
  codeconnections_connection_arn = var.codeconnections_connection_arn
  guarded_role_names             = var.guarded_role_names
  guarded_user_names             = var.guarded_user_names
  guarded_group_names            = var.guarded_group_names
}

# T-1315: the boundary of the pipeline's roles, created by envs/prod (an operator apply, before this root). Composed from the partition, this
# account and the policy's name, read here so a plan before envs/prod has created it fails with this message, not later at the role.
data "aws_partition" "current" {}

locals {
  pipeline_boundary_name = "zuz-prod-pipeline-boundary"
  pipeline_boundary_arn  = "arn:${data.aws_partition.current.partition}:iam::${var.prod_account_id}:policy/${local.pipeline_boundary_name}"
}

data "aws_iam_policy" "pipeline_boundary" {
  arn = local.pipeline_boundary_arn

  lifecycle {
    postcondition {
      condition     = self.name == local.pipeline_boundary_name && self.arn == local.pipeline_boundary_arn
      error_message = "The permissions boundary ${local.pipeline_boundary_name} was not found in the prod account: apply envs/prod first (T-1315), then this root."
    }
  }
}

# T-0084: the pipeline's roles. Their names are the module defaults, the same ones module.base composes into the bucket, key and secret
# policies; the starter_role_arn output checks the roles created against the ARNs those policies admit.
module "pipeline" {
  source = "../../modules/prod-pipeline"

  shared_account_id              = var.shared_account_id
  shared_region                  = var.shared_region
  codeconnections_connection_arn = var.codeconnections_connection_arn
  approval_topic_arn             = var.approval_topic_arn
  artifact_bucket_arn            = module.base.artifact_bucket_arn
  artifact_kms_key_arn           = module.base.kms_key_arn
  terraform_vars_parameter_arn   = module.base.terraform_vars_parameter_arn
  pager_endpoint_parameter_arn   = module.base.pager_endpoint_parameter_arn
  github_token_secret_arn        = module.base.github_token_secret_arn
  tags                           = local.tags
  permissions_boundary_arn       = data.aws_iam_policy.pipeline_boundary.arn

  # T-0096: the pipeline, its two builds and their log groups.
  github_repository           = var.github_repository
  staging_account_id          = var.staging_account_id
  codebuild_image             = var.codebuild_image
  review_status_creator       = var.review_status_creator
  provenance_since_commit     = var.provenance_since_commit
  provenance_accepted_commits = var.provenance_accepted_commits
  log_retention_in_days       = var.log_retention_in_days
}

# Kept here, not in outputs.tf, which is outside this card's files. The precondition fails the plan if the roles created differ from
# the ARNs the artifact bucket, key and secret policies admit (a precondition, not a check block, which tfsec cannot parse).
output "starter_role_arn" {
  description = "Put this in the repository variable AWS_PROD_PIPELINE_STARTER_ROLE_ARN (T-0079)."
  value       = module.pipeline.starter_role_arn

  precondition {
    condition = jsonencode(sort(values(module.base.pipeline_role_arns))) == jsonencode(sort([
      module.pipeline.pipeline_role_arn, module.pipeline.verify_role_arn, module.pipeline.deploy_role_arn,
    ]))
    error_message = "The roles created differ from the ARNs the artifact bucket, key and secret policies admit; keep the role names equal in both modules."
  }
}

# T-0085: the guard, checked here against the card's list, written out a second time from the resources' own ARNs rather than taken
# from the module, so a guard that lost an action or a resource, allowed anything, or detached-denied on every principal fails the plan.
locals {
  iam_arn = split(":role/", module.base.pipeline_role_arns.pipeline)[0]
  ssm_arn = split(":parameter/", module.base.terraform_vars_parameter_arn)[0]

  guard_protected_policy_arns = compact([module.base.guard_policy_arn, module.base.approver_policy_arn])
  guard_detach_actions        = ["iam:DetachRolePolicy", "iam:DetachUserPolicy", "iam:DetachGroupPolicy"]
  guard_detach_condition      = jsonencode({ ArnEquals = { "iam:PolicyARN" = local.guard_protected_policy_arns } })

  guard_required = concat(
    [
      {
        actions = [
          "codepipeline:PutApprovalResult", "codepipeline:UpdatePipeline", "codepipeline:DeletePipeline",
          "codepipeline:StartPipelineExecution", "codepipeline:StopPipelineExecution", "codepipeline:RetryStageExecution",
          "codepipeline:OverrideStageCondition", "codepipeline:DisableStageTransition", "codepipeline:EnableStageTransition",
        ]
        resources = [module.base.pipeline_arn, "${module.base.pipeline_arn}/*"]
      },
      {
        actions   = ["codebuild:UpdateProject", "codebuild:DeleteProject", "codebuild:StartBuild", "codebuild:StartBuildBatch", "codebuild:RetryBuild"]
        resources = module.base.project_arns
      },
      {
        actions = [
          "iam:PassRole", "iam:UpdateAssumeRolePolicy", "iam:PutRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy",
          "iam:DeleteRolePolicy", "iam:DeleteRole", "iam:UpdateRole", "iam:PutRolePermissionsBoundary", "iam:TagRole",
        ]
        resources = ["${module.base.pipeline_role_arns.pipeline}*"]
      },
      {
        actions   = ["iam:CreatePolicyVersion", "iam:DeletePolicy", "iam:SetDefaultPolicyVersion"]
        resources = local.guard_protected_policy_arns
      },
      {
        actions = ["ssm:PutParameter", "ssm:DeleteParameter", "ssm:LabelParameterVersion"]
        resources = [
          module.base.terraform_vars_parameter_arn, module.base.pager_endpoint_parameter_arn, "${local.ssm_arn}:parameter/zuz/prod/deployed-*",
        ]
      },
      {
        actions   = ["s3:PutBucketPolicy", "s3:DeleteBucketPolicy", "s3:PutObject", "s3:DeleteObject*"]
        resources = [module.base.artifact_bucket_arn, "${module.base.artifact_bucket_arn}/*"]
      },
      {
        actions   = ["kms:PutKeyPolicy", "kms:ScheduleKeyDeletion", "kms:DisableKey"]
        resources = [module.base.kms_key_arn]
      },
      {
        actions   = ["secretsmanager:PutSecretValue", "secretsmanager:PutResourcePolicy", "secretsmanager:DeleteResourcePolicy", "secretsmanager:DeleteSecret"]
        resources = [module.base.github_token_secret_arn]
      },
    ],
    [
      {
        # T-0085 review: the exempt roles cannot be taken over (trust, policies, passing, assuming) by a guarded principal.
        actions = ["sts:AssumeRole", "iam:PassRole", "iam:UpdateAssumeRolePolicy", "iam:PutRolePolicy", "iam:AttachRolePolicy"]
        resources = concat(
          [for n in ["zuz-deploy", "OrganizationAccountAccessRole", "zuz-break-glass"] : "${local.iam_arn}:role/${n}"],
          [for a in var.secret_admin_principal_arns : a if strcontains(a, ":role/")],
        )
      },
      {
        # Nor the approvers (or administrator users): no new key, password, MFA change, policy, service-specific credential or SSH key on them.
        actions = [
          "iam:CreateAccessKey", "iam:UpdateAccessKey", "iam:CreateLoginProfile", "iam:UpdateLoginProfile", "iam:EnableMFADevice", "iam:DeactivateMFADevice", "iam:ResyncMFADevice",
          "iam:PutUserPolicy", "iam:AttachUserPolicy", "iam:CreateServiceSpecificCredential", "iam:UploadSSHPublicKey",
        ]
        resources = concat(module.base.approver_user_arns, [for a in var.secret_admin_principal_arns : a if strcontains(a, ":user/")])
      },
    ],
    var.approver_iam_group_name == null ? [] : [{
      actions   = ["iam:AddUserToGroup", "iam:RemoveUserFromGroup"]
      resources = ["${local.iam_arn}:group/${var.approver_iam_group_name}"]
    }],
    var.codeconnections_connection_arn == null ? [] : [{
      actions   = ["codeconnections:UpdateConnectionInstallation", "codeconnections:DeleteConnection"]
      resources = [var.codeconnections_connection_arn]
    }],
  )

  guard_statements = jsondecode(module.base.guard_policy_json).Statement

  # Every required action on every required resource is denied by an unconditional Deny statement.
  guard_missing = flatten([for req in local.guard_required : [for a in req.actions : [for r in req.resources : "${a} on ${r}" if !anytrue([
    for s in local.guard_statements : try(s.Effect, "") == "Deny" && !can(s.Condition) && contains(flatten([try(s.Action, [])]), a) && contains(flatten([try(s.Resource, [])]), r)
  ])]]])
}

output "guard_policy_arn" {
  description = "T-0085: the managed deny policy attached to guarded_role_names, guarded_user_names and guarded_group_names."
  value       = module.base.guard_policy_arn

  precondition {
    condition     = length(local.guard_missing) == 0
    error_message = "The guard does not deny: ${join("; ", local.guard_missing)}."
  }

  # Only Deny; never NotAction, NotResource or a Principal (a NotAction Deny on a principal is a lockout, and this is an identity policy).
  precondition {
    condition = alltrue([for s in local.guard_statements : (
      try(s.Effect, "") == "Deny" && length(setintersection(keys(s), ["NotAction", "NotResource", "Principal", "NotPrincipal"])) == 0 &&
      !contains(flatten([try(s.Resource, [])]), "*") && !contains(flatten([try(s.Action, [])]), "*")
    )])
    error_message = "The guard holds only Deny statements, each with Action and Resource lists and no bare *."
  }

  # Detaching the guard or the approver policy is denied on any principal, but only for those two policies: the one conditional
  # statement is the Detach*Policy one, conditioned on exactly their ARNs. Without the condition it would stop every legacy detach.
  precondition {
    condition = anytrue([for s in local.guard_statements : (
      length(setsubtract(local.guard_detach_actions, flatten([try(s.Action, [])]))) == 0 && try(jsonencode(s.Condition), "") == local.guard_detach_condition
      )]) && alltrue([for s in local.guard_statements : (
      !can(s.Condition) || (try(jsonencode(s.Condition), "") == local.guard_detach_condition && length(setsubtract(flatten([try(s.Action, [])]), local.guard_detach_actions)) == 0)
    )])
    error_message = "The guard denies detaching itself and the approver policy from any principal, conditioned on iam:PolicyARN being exactly those two; no other statement is conditional."
  }
}

output "guard_policy_json" {
  description = "T-0085: the guard's document, for an Identity Center permission set T-0083's audit lists (docs/setup/prod-pipeline.md)."
  value       = module.base.guard_policy_json
}

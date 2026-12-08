# The prod pipeline guard (T-0085): one managed policy of Deny statements only, on the pipeline's resources, attached to the legacy
# principals T-0083's audit lists. CodePipeline has no resource policy, so a legacy role, user or group with broad codepipeline:*,
# codebuild:*, iam:PassRole or administrator rights could otherwise approve, edit the pipeline, start a build as its roles or change
# what it reads. An explicit deny wins over any allow, so this closes that for the principals it is attached to, and only for them.
#
# Never attached to (each refused by a precondition below): the pipeline's own roles, the approvers, prod's deploy role (it gets the
# same statements inline in envs/prod, without the deploy record it writes) and the administration paths that apply this root. Every
# ARN is composed from the name variables and data sources, the same names T-0081, T-0084 and T-0096 use; no account id or region.
#
# Limit: a guarded principal that keeps IAM write rights (iam:CreateRole, CreateUser, AttachRolePolicy on others) can create a new,
# unguarded principal. Only an Organizations SCP (Group A) or removing those rights closes that; T-0083 lists such principals.

locals {
  iam_arn = "arn:${local.partition}:iam::${local.account}"

  guard_policy_arn    = "${local.iam_arn}:policy/${var.guard_policy_name}"
  approver_policy_arn = local.has_group ? "${local.iam_arn}:policy/${var.approver_policy_name}" : null
  # Detaching either policy, or rewriting it, would undo the guard or widen who approves.
  protected_policy_arns = compact([local.guard_policy_arn, local.approver_policy_arn])
  # A group ARN carries its path; the approver group is matched with and without one.
  approver_group_arns = local.has_group ? ["${local.iam_arn}:group/${var.approver_iam_group_name}", "${local.iam_arn}:group/*/${var.approver_iam_group_name}"] : []

  pipeline_own_role_names = [var.pipeline_role_name, var.verify_role_name, var.deploy_role_name, var.starter_role_name]
  # The prefix covers the four roles with their default names; the exact ARNs cover them if one is renamed.
  pipeline_role_resources = distinct(concat(
    ["${local.iam_arn}:role/${var.pipeline_role_name}*"],
    [for n in local.pipeline_own_role_names : "${local.iam_arn}:role/${n}"],
  ))

  project_arns = [for p in local.project_names : "arn:${local.partition}:codebuild:${local.region}:${local.account}:project/${p}"]
  ssm_arn      = "arn:${local.partition}:ssm:${local.region}:${local.account}:parameter"
  parameter_arns = [
    "${local.ssm_arn}/${trimprefix(var.terraform_vars_parameter, "/")}",
    "${local.ssm_arn}/${trimprefix(var.pager_endpoint_parameter, "/")}",
  ]
  deployed_parameter_arn = "${local.ssm_arn}/${trimprefix(var.deployed_parameter_prefix, "/")}*"
  kms_alias_arn          = "arn:${local.partition}:kms:${local.region}:${local.account}:alias/${var.kms_key_alias}"

  # A connection made before the CodeStar Connections rename has a codestar-connections ARN, and both action prefixes still work on
  # it, so both forms of the ARN and both prefixes are denied.
  connection_arns = var.codeconnections_connection_arn == null ? [] : distinct([
    var.codeconnections_connection_arn,
    replace(var.codeconnections_connection_arn, ":codestar-connections:", ":codeconnections:"),
    replace(var.codeconnections_connection_arn, ":codeconnections:", ":codestar-connections:"),
  ])

  guard_statements = concat(
    [
      {
        # The card's nine, plus RollbackStage (re-runs Deploy on an earlier execution's artifacts) and PutActionRevision (feeds a
        # source action a revision).
        Sid    = "PipelineControl"
        Effect = "Deny"
        Action = [
          "codepipeline:PutApprovalResult", "codepipeline:UpdatePipeline", "codepipeline:DeletePipeline",
          "codepipeline:StartPipelineExecution", "codepipeline:StopPipelineExecution", "codepipeline:RetryStageExecution",
          "codepipeline:OverrideStageCondition", "codepipeline:DisableStageTransition", "codepipeline:EnableStageTransition",
          "codepipeline:RollbackStage", "codepipeline:PutActionRevision",
        ]
        Resource = [local.pipeline_arn, "${local.pipeline_arn}/*"]
      },
      {
        # The card's five, plus the other ways to run, stop or re-point a project: batch retry, stop, a webhook, a resource policy
        # that shares the project with another account.
        Sid    = "BuildProjects"
        Effect = "Deny"
        Action = [
          "codebuild:UpdateProject", "codebuild:DeleteProject", "codebuild:StartBuild", "codebuild:StartBuildBatch",
          "codebuild:RetryBuild", "codebuild:RetryBuildBatch", "codebuild:StopBuild", "codebuild:StopBuildBatch",
          "codebuild:CreateWebhook", "codebuild:UpdateWebhook", "codebuild:PutResourcePolicy",
        ]
        Resource = local.project_arns
      },
      {
        Sid    = "PipelineRoles"
        Effect = "Deny"
        Action = [
          "iam:PassRole", "iam:UpdateAssumeRolePolicy", "iam:PutRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy",
          "iam:DeleteRolePolicy", "iam:DeleteRole", "iam:UpdateRole", "iam:PutRolePermissionsBoundary", "iam:TagRole", "iam:UntagRole",
        ]
        Resource = local.pipeline_role_resources
      },
      {
        # IAM authorizes Detach*Policy on the principal, not on the policy: the policy is matched by iam:PolicyARN, on any principal.
        Sid       = "GuardAndApproverPolicyDetach"
        Effect    = "Deny"
        Action    = ["iam:DetachRolePolicy", "iam:DetachUserPolicy", "iam:DetachGroupPolicy"]
        Resource  = ["${local.iam_arn}:role/*", "${local.iam_arn}:user/*", "${local.iam_arn}:group/*"]
        Condition = { ArnEquals = { "iam:PolicyARN" = local.protected_policy_arns } }
      },
      {
        Sid      = "GuardAndApproverPolicyVersions"
        Effect   = "Deny"
        Action   = ["iam:CreatePolicyVersion", "iam:DeletePolicy", "iam:SetDefaultPolicyVersion"]
        Resource = local.protected_policy_arns
      },
    ],
    local.has_group ? [{
      Sid      = "ApproverGroupMembership"
      Effect   = "Deny"
      Action   = ["iam:AddUserToGroup", "iam:RemoveUserFromGroup"]
      Resource = local.approver_group_arns
    }] : [],
    [
      {
        # DeleteParameters is its own action: denying DeleteParameter alone would leave the batch delete open.
        Sid      = "PipelineParameters"
        Effect   = "Deny"
        Action   = ["ssm:PutParameter", "ssm:DeleteParameter", "ssm:DeleteParameters", "ssm:LabelParameterVersion"]
        Resource = local.parameter_arns
      },
      {
        # Prod's deploy record: Verify diffs from it and the gate checks it. Left out of zuz-deploy's inline copy, which writes it.
        Sid      = "DeployedRecord"
        Effect   = "Deny"
        Action   = ["ssm:PutParameter", "ssm:DeleteParameter", "ssm:DeleteParameters", "ssm:LabelParameterVersion"]
        Resource = [local.deployed_parameter_arn]
      },
      {
        # Versioning and lifecycle as well, as the bucket policy has them (T-0081).
        Sid    = "ArtifactBucket"
        Effect = "Deny"
        Action = [
          "s3:PutBucketPolicy", "s3:DeleteBucketPolicy", "s3:PutObject", "s3:DeleteObject*", "s3:PutBucketVersioning",
          "s3:PutLifecycleConfiguration",
        ]
        Resource = [aws_s3_bucket.artifacts.arn, "${aws_s3_bucket.artifacts.arn}/*"]
      },
      {
        Sid      = "ArtifactKey"
        Effect   = "Deny"
        Action   = ["kms:PutKeyPolicy", "kms:ScheduleKeyDeletion", "kms:DisableKey"]
        Resource = [aws_kms_key.artifacts.arn]
      },
      {
        # zuz-deploy's inline copy matches the key by this alias (envs/prod cannot know the key id), so the alias is held in place.
        Sid      = "ArtifactKeyAlias"
        Effect   = "Deny"
        Action   = ["kms:DeleteAlias", "kms:UpdateAlias"]
        Resource = [local.kms_alias_arn]
      },
      {
        # UpdateSecret can set a value too (T-0081's secret policy denies it to all but the admins).
        Sid    = "GitHubTokenSecret"
        Effect = "Deny"
        Action = [
          "secretsmanager:PutSecretValue", "secretsmanager:UpdateSecret", "secretsmanager:PutResourcePolicy",
          "secretsmanager:DeleteResourcePolicy", "secretsmanager:DeleteSecret",
        ]
        Resource = [aws_secretsmanager_secret.github_token.arn]
      },
    ],
    [{
      # The principals the guard is never attached to are the way around it: a guarded administrator that could rewrite
      # zuz-break-glass's trust (dropping its MFA condition), attach a policy to it, pass it to a service or assume it would act as an
      # unguarded administrator and detach the guard. So the exempt roles may not be changed, passed or assumed by a guarded
      # principal. Their legitimate users are not guarded: zuz-deploy is assumed from club-shared's zuz-github-ci-prod, zuz-break-glass
      # from club-shared's Identity Center roles (break_glass_principal_arns), OrganizationAccountAccessRole from the management
      # account, the secret admins through Identity Center (SAML); the guard is attached only to principals of this account.
      Sid    = "ExemptRoles"
      Effect = "Deny"
      Action = [
        "sts:AssumeRole", "iam:PassRole", "iam:UpdateAssumeRolePolicy", "iam:PutRolePolicy", "iam:AttachRolePolicy",
        "iam:DetachRolePolicy", "iam:DeleteRolePolicy", "iam:PutRolePermissionsBoundary", "iam:DeleteRolePermissionsBoundary",
        "iam:UpdateRole", "iam:DeleteRole", "iam:TagRole", "iam:UntagRole",
      ]
      Resource = local.exempt_role_arns
    }],
    length(local.protected_user_arns) == 0 ? [] : [{
      # Minting a key or a password for an approver (or an administrator user), or turning off its MFA, would let a guarded principal
      # approve as them; so would a policy written onto them. A service-specific credential (CodeCommit, Bedrock) and an SSH public
      # key (T-1300) are credentials minted for the user too: hardening, since neither approves a pipeline by itself. The approvers are read from the group at every plan: re-apply after
      # adding one.
      Sid    = "ApproverAndAdminUserCredentials"
      Effect = "Deny"
      Action = [
        "iam:CreateAccessKey", "iam:UpdateAccessKey", "iam:CreateLoginProfile", "iam:UpdateLoginProfile", "iam:EnableMFADevice",
        "iam:DeactivateMFADevice", "iam:ResyncMFADevice", "iam:PutUserPolicy", "iam:AttachUserPolicy",
        "iam:CreateServiceSpecificCredential", "iam:UploadSSHPublicKey",
      ]
      Resource = local.protected_user_arns
    }],
    length(local.connection_arns) == 0 ? [] : [{
      Sid    = "SourceConnection"
      Effect = "Deny"
      Action = [
        "codeconnections:UpdateConnectionInstallation", "codeconnections:DeleteConnection",
        "codestar-connections:UpdateConnectionInstallation", "codestar-connections:DeleteConnection",
      ]
      Resource = local.connection_arns
    }],
  )

  guard_policy_json = jsonencode({ Version = "2012-10-17", Statement = local.guard_statements })

  # --- Who the guard may never be attached to -------------------------------------------------------------------------------------

  # secret_admin_principal_arns names who applies this root (docs/setup/prod-pipeline.md); its role and user names, as patterns.
  admin_arn_names = [for a in var.secret_admin_principal_arns : {
    kind = strcontains(a, ":role/") ? "role" : strcontains(a, ":user/") ? "user" : "other"
    # IAM names hold [A-Za-z0-9+=,.@_-]; of those only . and + mean something in a regex. Then the ArnLike wildcards.
    regex = "^${replace(replace(replace(replace(element(split("/", a), length(split("/", a)) - 1), ".", "\\."), "+", "\\+"), "*", ".*"), "?", ".")}$"
  }]
  admin_role_regexes = [for a in local.admin_arn_names : a.regex if a.kind == "role"]
  admin_user_regexes = [for a in local.admin_arn_names : a.regex if a.kind == "user"]

  approver_user_names = flatten([for g in data.aws_iam_group.approvers : [for u in g.users : u.user_name]])
  approver_user_arns  = flatten([for g in data.aws_iam_group.approvers : [for u in g.users : u.arn]])

  exempt_role_arns = distinct(concat(
    [for n in concat([var.prod_deploy_role_name], var.admin_role_names) : "${local.iam_arn}:role/${n}"],
    [for a in var.secret_admin_principal_arns : a if strcontains(a, ":role/")],
  ))
  protected_user_arns = distinct(concat(local.approver_user_arns, [for a in var.secret_admin_principal_arns : a if strcontains(a, ":user/")]))

  refused_pipeline_roles = [for n in var.guarded_role_names : n if startswith(n, var.pipeline_role_name) || contains(local.pipeline_own_role_names, n)]
  refused_deploy_roles   = [for n in var.guarded_role_names : n if n == var.prod_deploy_role_name]
  refused_admin_roles = [for n in var.guarded_role_names : n if(
    contains(var.admin_role_names, n) || anytrue([for r in local.admin_role_regexes : can(regex(r, n))])
  )]
  # Identity Center roles (approvers by permission set among them) and service-linked roles cannot have a policy attached.
  refused_managed_roles = [for n in var.guarded_role_names : n if startswith(n, "AWSReservedSSO_") || startswith(n, "AWSServiceRoleFor")]
  refused_users = [for n in var.guarded_user_names : n if(
    contains(local.approver_user_names, n) || anytrue([for r in local.admin_user_regexes : can(regex(r, n))])
  )]
  refused_groups = [for n in var.guarded_group_names : n if local.has_group && n == var.approver_iam_group_name]
}

# The approver group's members: never guarded (they would lose PutApprovalResult), and their credentials are denied to the guarded.
data "aws_iam_group" "approvers" {
  count = local.has_group ? 1 : 0

  group_name = var.approver_iam_group_name
}

resource "aws_iam_policy" "guard" {
  name        = var.guard_policy_name
  description = "Denies the prod release pipeline's resources to the principals it is attached to (T-0085)"
  policy      = local.guard_policy_json
  tags        = var.tags

  lifecycle {
    precondition {
      condition     = length(local.guard_policy_json) <= 6144
      error_message = "The guard is ${length(local.guard_policy_json)} characters, over the 6,144 of a managed policy (each approver adds about 50)."
    }
    precondition {
      condition     = length(local.refused_pipeline_roles) == 0
      error_message = "The guard would be attached to one of the pipeline's own roles (${join(", ", local.refused_pipeline_roles)}); it would stop the pipeline. Remove it from guarded_role_names."
    }
    precondition {
      condition     = length(local.refused_deploy_roles) == 0
      error_message = "The guard would be attached to prod's deploy role (${join(", ", local.refused_deploy_roles)}), which must write the deploy record; it carries its own inline deny in envs/prod. Remove it from guarded_role_names."
    }
    precondition {
      condition     = length(local.refused_admin_roles) == 0
      error_message = "The guard would be attached to an administration path (${join(", ", local.refused_admin_roles)}: admin_role_names or secret_admin_principal_arns); that administrator could no longer detach it or apply this root. Remove it from guarded_role_names."
    }
    precondition {
      condition     = length(local.refused_managed_roles) == 0
      error_message = "IAM cannot attach a policy to an Identity Center or service-linked role (${join(", ", local.refused_managed_roles)}). Add the guard to the permission set in Identity Center instead (docs/setup/prod-pipeline.md)."
    }
    precondition {
      condition     = length(local.refused_users) == 0
      error_message = "The guard would be attached to an approver or an administrator in secret_admin_principal_arns (${join(", ", local.refused_users)}). Remove them from guarded_user_names."
    }
    precondition {
      condition     = length(local.refused_groups) == 0
      error_message = "The guard would be attached to the approver group (${join(", ", local.refused_groups)}); nobody could approve. Remove it from guarded_group_names."
    }
  }
}

resource "aws_iam_role_policy_attachment" "guard" {
  for_each = toset(var.guarded_role_names)

  role       = each.value
  policy_arn = aws_iam_policy.guard.arn
}

resource "aws_iam_user_policy_attachment" "guard" {
  for_each = toset(var.guarded_user_names)

  user       = each.value
  policy_arn = aws_iam_policy.guard.arn
}

resource "aws_iam_group_policy_attachment" "guard" {
  for_each = toset(var.guarded_group_names)

  group      = each.value
  policy_arn = aws_iam_policy.guard.arn
}

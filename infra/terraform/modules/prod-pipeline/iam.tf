# The prod pipeline's roles (T-0084): pipeline service, verify build, deploy build and starter. They are the only principals that touch
# prod through the pipeline. CodePipeline has no resource policy, so each trust policy pins the role to its own pipeline or project
# (aws:SourceArn and aws:SourceAccount): a legacy pipeline or project in this account cannot run as it, even holding iam:PassRole.
# Every ARN is composed from the name variables and data sources (the pipeline and projects are T-0096's); no account id or region
# name is written here. No role may approve, edit the pipeline or its projects, or use IAM beyond the pipeline's one PassRole.

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
data "aws_region" "current" {}

locals {
  partition = data.aws_partition.current.partition
  account   = data.aws_caller_identity.current.account_id
  region    = data.aws_region.current.name

  pipeline_arn = "arn:${local.partition}:codepipeline:${local.region}:${local.account}:${var.pipeline_name}"
  project_arn = {
    verify = "arn:${local.partition}:codebuild:${local.region}:${local.account}:project/${var.verify_project_name}"
    deploy = "arn:${local.partition}:codebuild:${local.region}:${local.account}:project/${var.deploy_project_name}"
  }
  log_group_arn = {
    verify = "arn:${local.partition}:logs:${local.region}:${local.account}:log-group:/aws/codebuild/${var.verify_project_name}"
    deploy = "arn:${local.partition}:logs:${local.region}:${local.account}:log-group:/aws/codebuild/${var.deploy_project_name}"
  }
  build_role_arns = [
    "arn:${local.partition}:iam::${local.account}:role/${var.verify_role_name}",
    "arn:${local.partition}:iam::${local.account}:role/${var.deploy_role_name}",
  ]
  # T-1310: club-shared's registry is in the shared region (var.shared_region), not the pipeline's; its release repositories are replicated
  # to the pipeline's own region (T-1319), where Verify only looks digests up.
  ecr_repository_arns         = [for r in var.ecr_repository_names : "arn:${local.partition}:ecr:${var.shared_region}:${var.shared_account_id}:repository/${r}"]
  ecr_replica_repository_arns = [for r in var.ecr_repository_names : "arn:${local.partition}:ecr:${local.region}:${var.shared_account_id}:repository/${r}"]
  deployed_image_tag_arn      = "arn:${local.partition}:ssm:${local.region}:${local.account}:parameter/${trimprefix(var.deployed_image_tag_parameter, "/")}"
  prod_ci_role_arn            = "arn:${local.partition}:iam::${var.shared_account_id}:role/${var.prod_ci_role_name}"
  handoff_role_arn            = "arn:${local.partition}:iam::${var.shared_account_id}:role/${var.handoff_role_name}"
  artifact_objects_arn        = "${var.artifact_bucket_arn}/*"
  codebuild_service           = "codebuild.amazonaws.com"
  codepipeline_service        = "codepipeline.amazonaws.com"
  source_account_conditions   = { test = "StringEquals", variable = "aws:SourceAccount", values = [local.account] }
}

# --- Trust ----------------------------------------------------------------------------------------------------------------------

data "aws_iam_policy_document" "trust_pipeline" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = [local.codepipeline_service]
    }
    condition {
      test     = "ArnEquals"
      variable = "aws:SourceArn"
      values   = [local.pipeline_arn]
    }
    condition {
      test     = local.source_account_conditions.test
      variable = local.source_account_conditions.variable
      values   = local.source_account_conditions.values
    }
  }
}

data "aws_iam_policy_document" "trust_verify" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = [local.codebuild_service]
    }
    condition {
      test     = "ArnEquals"
      variable = "aws:SourceArn"
      values   = [local.project_arn.verify]
    }
    condition {
      test     = local.source_account_conditions.test
      variable = local.source_account_conditions.variable
      values   = local.source_account_conditions.values
    }
  }
}

data "aws_iam_policy_document" "trust_deploy" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = [local.codebuild_service]
    }
    condition {
      test     = "ArnEquals"
      variable = "aws:SourceArn"
      values   = [local.project_arn.deploy]
    }
    condition {
      test     = local.source_account_conditions.test
      variable = local.source_account_conditions.variable
      values   = local.source_account_conditions.values
    }
  }
}

# Exactly one AWS principal: the shared account's GitHub handoff role (T-0078). No Federated principal, no wildcard; GitHub can only
# propose a tag through it.
data "aws_iam_policy_document" "trust_starter" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "AWS"
      identifiers = [local.handoff_role_arn]
    }
  }
}

# --- Permissions ----------------------------------------------------------------------------------------------------------------

data "aws_iam_policy_document" "pipeline" {
  statement {
    sid       = "ArtifactBucket"
    actions   = ["s3:GetBucketLocation", "s3:GetBucketVersioning", "s3:ListBucket"]
    resources = [var.artifact_bucket_arn]
  }

  # Artifact object keys are generated per execution; the bucket is the pipeline's own.
  #tfsec:ignore:aws-iam-no-policy-wildcards
  statement {
    sid       = "ArtifactObjects"
    actions   = ["s3:GetObject", "s3:GetObjectVersion", "s3:PutObject"]
    resources = [local.artifact_objects_arn]
  }

  statement {
    sid       = "ArtifactKey"
    actions   = ["kms:Decrypt", "kms:GenerateDataKey"]
    resources = [var.artifact_kms_key_arn]
  }

  statement {
    sid       = "Connection"
    actions   = ["codeconnections:UseConnection"]
    resources = [var.codeconnections_connection_arn]

    # The connection's GitHub App may reach more repositories than this one (T-1328).
    condition {
      test     = "StringEquals"
      variable = "codeconnections:FullRepositoryId"
      values   = [var.github_repository]
    }
  }

  statement {
    sid       = "Builds"
    actions   = ["codebuild:StartBuild", "codebuild:BatchGetBuilds"]
    resources = values(local.project_arn)
  }

  statement {
    sid       = "PassBuildRolesToBuild"
    actions   = ["iam:PassRole"]
    resources = local.build_role_arns
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = [local.codebuild_service]
    }
  }

  dynamic "statement" {
    for_each = var.approval_topic_arn == null ? [] : [var.approval_topic_arn]
    content {
      sid       = "ApprovalTopic"
      actions   = ["sns:Publish"]
      resources = [statement.value]
    }
  }
}

data "aws_iam_policy_document" "verify" {
  # Log streams are named per build.
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = [local.log_group_arn.verify, "${local.log_group_arn.verify}:*"]
  }

  # Artifact object keys are generated per execution; the bucket is the pipeline's own.
  #tfsec:ignore:aws-iam-no-policy-wildcards
  statement {
    sid       = "ArtifactObjects"
    actions   = ["s3:GetObject", "s3:GetObjectVersion", "s3:PutObject"]
    resources = [local.artifact_objects_arn]
  }

  statement {
    sid       = "ArtifactKey"
    actions   = ["kms:Decrypt", "kms:GenerateDataKey"]
    resources = [var.artifact_kms_key_arn]
  }

  statement {
    sid       = "Images"
    actions   = ["ecr:BatchGetImage", "ecr:DescribeImages"]
    resources = local.ecr_repository_arns
  }

  # T-1310: the wait for the replica (verify.sh) describes digests in the replica registry in the pipeline's region; the replica's
  # repository policy admits this role for ecr:DescribeImages alone (T-1319, the same describe pattern as the source). Describe only.
  statement {
    sid       = "ImagesReplica"
    actions   = ["ecr:DescribeImages"]
    resources = local.ecr_replica_repository_arns
  }

  statement {
    sid       = "DeployedRecord"
    actions   = ["ssm:GetParameter"]
    resources = [local.deployed_image_tag_arn]
  }

  statement {
    sid       = "GitHubToken"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [var.github_token_secret_arn]
  }

  # The source artifact is a CODEBUILD_CLONE_REF: the build clones the release commit with history through the connection.
  statement {
    sid       = "Connection"
    actions   = ["codeconnections:UseConnection"]
    resources = [var.codeconnections_connection_arn]

    # The connection's GitHub App may reach more repositories than this one (T-1328).
    condition {
      test     = "StringEquals"
      variable = "codeconnections:FullRepositoryId"
      values   = [var.github_repository]
    }
  }
}

data "aws_iam_policy_document" "deploy" {
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = [local.log_group_arn.deploy, "${local.log_group_arn.deploy}:*"]
  }

  # Artifact object keys are generated per execution; the bucket is the pipeline's own.
  #tfsec:ignore:aws-iam-no-policy-wildcards
  statement {
    sid       = "ArtifactObjects"
    actions   = ["s3:GetObject", "s3:GetObjectVersion"]
    resources = [local.artifact_objects_arn]
  }

  statement {
    sid       = "ArtifactKey"
    actions   = ["kms:Decrypt"]
    resources = [var.artifact_kms_key_arn]
  }

  # CodeBuild reads PARAMETER_STORE variables with GetParameters.
  statement {
    sid       = "Parameters"
    actions   = ["ssm:GetParameters"]
    resources = [var.terraform_vars_parameter_arn, var.pager_endpoint_parameter_arn]
  }

  # The deploy reaches prod exactly as the GitHub prod job did: through the shared account's prod CI role, which T-0078 re-trusts to
  # this role alone.
  statement {
    sid       = "AssumeProdCiRole"
    actions   = ["sts:AssumeRole"]
    resources = [local.prod_ci_role_arn]
  }

  # The source artifact is a CODEBUILD_CLONE_REF: the build clones the release commit through the connection (T-1302).
  statement {
    sid       = "Connection"
    actions   = ["codeconnections:UseConnection"]
    resources = [var.codeconnections_connection_arn]

    # The connection's GitHub App may reach more repositories than this one (T-1328).
    condition {
      test     = "StringEquals"
      variable = "codeconnections:FullRepositoryId"
      values   = [var.github_repository]
    }
  }
}

data "aws_iam_policy_document" "starter" {
  statement {
    sid       = "StartPipeline"
    actions   = ["codepipeline:StartPipelineExecution", "codepipeline:GetPipelineExecution", "codepipeline:ListPipelineExecutions"]
    resources = [local.pipeline_arn]
  }
}

# --- Roles ----------------------------------------------------------------------------------------------------------------------

resource "aws_iam_role" "pipeline" {
  name               = var.pipeline_role_name
  path               = "/"
  description        = "Prod release pipeline service role, usable only by ${var.pipeline_name} (T-0084)"
  assume_role_policy = data.aws_iam_policy_document.trust_pipeline.json
  tags               = var.tags

  # T-1315: zuz-prod-pipeline-boundary, not zuz-prod-boundary (whose pipeline guard denies what these roles do).
  permissions_boundary = var.permissions_boundary_arn
}

resource "aws_iam_role_policy" "pipeline" {
  name   = "pipeline"
  role   = aws_iam_role.pipeline.name
  policy = data.aws_iam_policy_document.pipeline.json
}

resource "aws_iam_role" "verify" {
  name               = var.verify_role_name
  path               = "/"
  description        = "Prod pipeline verify build role, usable only by ${var.verify_project_name} (T-0084)"
  assume_role_policy = data.aws_iam_policy_document.trust_verify.json
  tags               = var.tags

  # T-1315: zuz-prod-pipeline-boundary, not zuz-prod-boundary (whose pipeline guard denies what these roles do).
  permissions_boundary = var.permissions_boundary_arn
}

resource "aws_iam_role_policy" "verify" {
  name   = "verify"
  role   = aws_iam_role.verify.name
  policy = data.aws_iam_policy_document.verify.json
}

resource "aws_iam_role" "deploy" {
  name               = var.deploy_role_name
  path               = "/"
  description        = "Prod pipeline deploy build role, usable only by ${var.deploy_project_name} (T-0084)"
  assume_role_policy = data.aws_iam_policy_document.trust_deploy.json
  tags               = var.tags

  # T-1315: zuz-prod-pipeline-boundary, not zuz-prod-boundary (whose pipeline guard denies what these roles do).
  permissions_boundary = var.permissions_boundary_arn
}

resource "aws_iam_role_policy" "deploy" {
  name   = "deploy"
  role   = aws_iam_role.deploy.name
  policy = data.aws_iam_policy_document.deploy.json
}

resource "aws_iam_role" "starter" {
  name               = var.starter_role_name
  path               = "/"
  description        = "Starts ${var.pipeline_name}; assumable only by the shared account's GitHub handoff role (T-0084)"
  assume_role_policy = data.aws_iam_policy_document.trust_starter.json
  tags               = var.tags

  # T-1315: zuz-prod-pipeline-boundary, not zuz-prod-boundary (whose pipeline guard denies what these roles do).
  permissions_boundary = var.permissions_boundary_arn
}

resource "aws_iam_role_policy" "starter" {
  name   = "start"
  role   = aws_iam_role.starter.name
  policy = data.aws_iam_policy_document.starter.json
}

# T-1315: what the four roles' permission documents grant (role, sid, actions, resources), for the test that judges every grant against
# zuz-prod-pipeline-boundary. The documents are the ones attached above; nothing else is attached to a role.
output "role_grants" {
  description = "Every statement of the four roles' permission documents: role key, sid, effect, actions and resources."
  value = flatten([
    for k, d in {
      pipeline = data.aws_iam_policy_document.pipeline
      verify   = data.aws_iam_policy_document.verify
      deploy   = data.aws_iam_policy_document.deploy
      starter  = data.aws_iam_policy_document.starter
      } : [for s in d.statement : {
        role      = k
        sid       = s.sid
        effect    = coalesce(s.effect, "Allow")
        actions   = tolist(s.actions)
        resources = tolist(s.resources)
    }]
  ])
}

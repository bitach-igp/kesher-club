# The prod release pipeline (T-0096): Source (the release commit, cloned with history) -> Verify -> Approve (manual, on the reviewed
# diff) -> Deploy. GitHub can only start it (StartPipelineExecution through the starter role) with a tag and a pinned revision. Both
# buildspecs are inline, rendered here from buildspec/*.yml.tftpl and T-0082's scripts, so they change only when an administrator applies
# envs/prod-pipeline, never from a push. The Deploy build runs the gate, then the release-record check (T-1302), then deploy.sh's phases.

locals {
  # T-0084's roles, composed from the created role (path "/") so the reference also orders the apply.
  role_arn = { for k, r in { pipeline = aws_iam_role.pipeline, verify = aws_iam_role.verify, deploy = aws_iam_role.deploy } :
  k => "arn:${local.partition}:iam::${local.account}:role/${r.name}" }

  # The only PATH the builds use; set by each buildspec's first command, before anything else runs.
  build_path = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

  # CodePipeline substitutes #{...} into action configuration without escaping. So no action reads a pipeline variable (#{variables.*}):
  # the starter sets those, and a quote in one would inject environment variables (BASH_ENV, MIN_AGE, ...) into a build. Every value
  # substituted is a Verify export the verify buildspec has checked to carry no quote: IMAGE_TAG is derived from the verified commit,
  # never taken from the starter, and IMAGE_DIGESTS is re-encoded as app=digest pairs.
  approval_custom_data = join(" ", [
    "Prod release #{Verify.IMAGE_TAG} (the verified commit's tag): prod is on #{Verify.PROD_COMMIT}, proposed #{Verify.PROPOSED_COMMIT}.",
    "Sensitive paths changed: #{Verify.SENSITIVE_PATHS}. Provenance: #{Verify.PROVENANCE}.",
    "Review the diff at the link. The image digests and each commit's pull request and review are in the Verify log: #{Verify.VERIFY_LOG_URL}",
  ])

  deploy_environment_variables = jsonencode([
    { name = "IMAGE_TAG", value = "#{Verify.IMAGE_TAG}", type = "PLAINTEXT" },
    { name = "PROD_COMMIT", value = "#{Verify.PROD_COMMIT}", type = "PLAINTEXT" },
    { name = "IMAGE_DIGESTS", value = "#{Verify.IMAGE_DIGESTS}", type = "PLAINTEXT" },
  ])

  # PARAMETER_STORE variables take the parameter's name.
  parameter_name = { for k, arn in { TERRAFORM_VARS = var.terraform_vars_parameter_arn, TF_VAR_pager_endpoint = var.pager_endpoint_parameter_arn } :
  k => "/${split(":parameter/", arn)[1]}" }

  # T-1310: SHARED_REGION is club-shared's region (verify.sh and record.sh read ECR and the release record there); AWS_REGION stays the
  # pipeline's. The deploy build also sets configure-profiles.sh's two variables, which it requires (no fallback).
  common_env = { SHARED_ACCOUNT_ID = var.shared_account_id, GITHUB_REPOSITORY = var.github_repository, AWS_REGION = local.region, SHARED_REGION = var.shared_region }
  verify_env = merge(local.common_env, { REVIEW_STATUS_CREATOR = var.review_status_creator == null ? "" : var.review_status_creator },
    var.provenance_since_commit == null ? {} : { PROVENANCE_SINCE_COMMIT = var.provenance_since_commit },
  length(var.provenance_accepted_commits) == 0 ? {} : { PROVENANCE_ACCEPTED_COMMITS = join(" ", var.provenance_accepted_commits) })
  # STAGING_ACCOUNT_ID is left out while unset: the gate then refuses (it requires 12 digits).
  deploy_env = merge(local.common_env, { PROD_ACCOUNT_ID = local.account, PROD_CI_ROLE_ARN = local.prod_ci_role_arn, WAIT_FOR_SOAK = "1", AWS_SHARED_REGION = var.shared_region, AWS_WORKLOAD_REGION = local.region },
  var.staging_account_id == null ? {} : { STAGING_ACCOUNT_ID = var.staging_account_id })

  buildspec = {
    verify = templatefile("${path.module}/buildspec/verify.yml.tftpl", { path = local.build_path, verify_sh = chomp(file("${path.module}/scripts/verify.sh")) })
    deploy = templatefile("${path.module}/buildspec/deploy.yml.tftpl", {
      path              = local.build_path, gate_sh = chomp(file("${path.module}/scripts/gate.sh")), record_sh = chomp(file("${path.module}/scripts/record.sh")),
      guard_sh          = chomp(file("${path.module}/scripts/guard.sh")), hashicorp_key = chomp(file("${path.module}/keys/hashicorp-security.asc")),
      terraform_version = var.terraform_version, terraform_zip_sha256 = var.terraform_zip_sha256,
    })
  }
}

# No customer key: the artifact key's policy (T-0081) admits only the pipeline's roles, not CloudWatch Logs; the logs hold no secret
# (CodeBuild masks the PARAMETER_STORE and SECRETS_MANAGER values).
#tfsec:ignore:aws-cloudwatch-log-group-customer-key
resource "aws_cloudwatch_log_group" "build" {
  for_each          = { verify = var.verify_project_name, deploy = var.deploy_project_name }
  name              = "/aws/codebuild/${each.value}"
  retention_in_days = var.log_retention_in_days
  tags              = var.tags
}

resource "aws_codebuild_project" "verify" {
  name          = var.verify_project_name
  description   = "Prod release Verify (T-0096): tag, images, provenance and the diff for the approval; nothing from the revision runs"
  service_role  = local.role_arn.verify
  build_timeout = 60
  tags          = var.tags

  source {
    type      = "CODEPIPELINE"
    buildspec = local.buildspec.verify
  }

  artifacts {
    type = "CODEPIPELINE"
  }

  environment {
    compute_type    = "BUILD_GENERAL1_SMALL"
    type            = "LINUX_CONTAINER"
    image           = var.codebuild_image
    privileged_mode = false

    dynamic "environment_variable" {
      for_each = local.verify_env
      content {
        name  = environment_variable.key
        type  = "PLAINTEXT"
        value = environment_variable.value
      }
    }

    environment_variable {
      name  = "GITHUB_TOKEN"
      type  = "SECRETS_MANAGER"
      value = var.github_token_secret_arn
    }
  }

  logs_config {
    cloudwatch_logs {
      group_name = aws_cloudwatch_log_group.build["verify"].name
    }
  }

  lifecycle {
    precondition {
      condition     = try(length(var.review_status_creator), 0) > 0
      error_message = "review_status_creator must be the zuz-autopilot App's bot login; Verify checks each autopilot/review status against it."
    }
  }
}

resource "aws_codebuild_project" "deploy" {
  name          = var.deploy_project_name
  description   = "Prod release Deploy (T-0096, T-1302): the soak gate, the release-record check, then deploy.sh for prod"
  service_role  = local.role_arn.deploy
  build_timeout = 240 # up to 60 minutes of soak wait plus the 150-minute deploy
  tags          = var.tags

  source {
    type      = "CODEPIPELINE"
    buildspec = local.buildspec.deploy
  }

  artifacts {
    type = "CODEPIPELINE"
  }

  environment {
    compute_type    = "BUILD_GENERAL1_SMALL"
    type            = "LINUX_CONTAINER"
    image           = var.codebuild_image
    privileged_mode = false

    dynamic "environment_variable" {
      for_each = local.deploy_env
      content {
        name  = environment_variable.key
        type  = "PLAINTEXT"
        value = environment_variable.value
      }
    }

    dynamic "environment_variable" {
      for_each = local.parameter_name
      content {
        name  = environment_variable.key
        type  = "PARAMETER_STORE"
        value = environment_variable.value
      }
    }
  }

  logs_config {
    cloudwatch_logs {
      group_name = aws_cloudwatch_log_group.build["deploy"].name
    }
  }
}

# No trigger: the source action detects no changes, so the only way in is StartPipelineExecution (the starter role, T-0084).
resource "aws_codepipeline" "this" {
  name           = var.pipeline_name
  role_arn       = local.role_arn.pipeline
  pipeline_type  = "V2"
  execution_mode = "SUPERSEDED"
  tags           = var.tags

  artifact_store {
    type     = "S3"
    location = split(":::", var.artifact_bucket_arn)[1]
    encryption_key {
      type = "KMS"
      id   = var.artifact_kms_key_arn
    }
  }

  # Set by the starter (T-0079) for the execution's record only: no action reads them. What runs is the source revision the starter
  # pins (sourceRevisions COMMIT_ID); Verify derives the tag from it, so the approval and Deploy name the commit that was verified.
  variable {
    name        = "IMAGE_TAG"
    description = "The tag the starter proposes (informational; Verify derives the tag from the source commit)."
  }

  variable {
    name        = "STAGING_RUN_URL"
    description = "The GitHub run that deployed and smoked the tag on staging (informational; read by no action)."
  }

  stage {
    name = "Source"
    action {
      name             = "Source"
      category         = "Source"
      owner            = "AWS"
      provider         = "CodeStarSourceConnection"
      version          = "1"
      output_artifacts = ["source"]
      configuration = {
        ConnectionArn        = var.codeconnections_connection_arn
        FullRepositoryId     = var.github_repository
        BranchName           = "main"
        DetectChanges        = "false"
        OutputArtifactFormat = "CODEBUILD_CLONE_REF"
      }
    }
  }

  stage {
    name = "Verify"
    action {
      name            = "Verify"
      category        = "Build"
      owner           = "AWS"
      provider        = "CodeBuild"
      version         = "1"
      namespace       = "Verify"
      input_artifacts = ["source"]
      configuration = {
        ProjectName = aws_codebuild_project.verify.name
      }
    }
  }

  # Stage and action are both Approve: T-0081's approver policy composes <pipeline>/Approve/Approve.
  stage {
    name = "Approve"
    action {
      name     = "Approve"
      category = "Approval"
      owner    = "AWS"
      provider = "Manual"
      version  = "1"
      configuration = merge(
        { ExternalEntityLink = "#{Verify.COMPARE_URL}", CustomData = local.approval_custom_data },
        var.approval_topic_arn == null ? {} : { NotificationArn = var.approval_topic_arn },
      )
    }
  }

  stage {
    name = "Deploy"
    action {
      name            = "Deploy"
      category        = "Build"
      owner           = "AWS"
      provider        = "CodeBuild"
      version         = "1"
      input_artifacts = ["source"]
      configuration = {
        ProjectName          = aws_codebuild_project.deploy.name
        EnvironmentVariables = local.deploy_environment_variables
      }
    }
  }
}

# Checks for modules/prod-pipeline (T-0084): the prod pipeline's four roles. The pipeline service role and the two build roles are
# usable only by their own pipeline or project (aws:SourceArn and aws:SourceAccount in each trust policy), the starter role only by
# the shared account's handoff role, and no role can approve, edit the pipeline or its projects, or reach IAM beyond one PassRole.
# Every ARN is composed from name variables and data sources. Applied against a mock provider, so nothing is created.

mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = {
      partition = "aws"
    }
  }

  mock_data "aws_caller_identity" {
    defaults = {
      account_id = "111111111111"
    }
  }

  mock_data "aws_region" {
    defaults = {
      name = "eu-west-1"
    }
  }

  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Id\":\"unexpected\"}"
    }
  }
}

# The mock provider renders no policy JSON, so the policy asserts read each document's statement blocks. Each document gets a distinct
# json here so the wiring asserts (which document a role carries) cannot pass on the wrong one.
override_data {
  target = data.aws_iam_policy_document.trust_pipeline
  values = { json = "{\"Id\":\"trust_pipeline\"}" }
}

override_data {
  target = data.aws_iam_policy_document.trust_verify
  values = { json = "{\"Id\":\"trust_verify\"}" }
}

override_data {
  target = data.aws_iam_policy_document.trust_deploy
  values = { json = "{\"Id\":\"trust_deploy\"}" }
}

override_data {
  target = data.aws_iam_policy_document.trust_starter
  values = { json = "{\"Id\":\"trust_starter\"}" }
}

override_data {
  target = data.aws_iam_policy_document.pipeline
  values = { json = "{\"Id\":\"pipeline\"}" }
}

override_data {
  target = data.aws_iam_policy_document.verify
  values = { json = "{\"Id\":\"verify\"}" }
}

override_data {
  target = data.aws_iam_policy_document.deploy
  values = { json = "{\"Id\":\"deploy\"}" }
}

override_data {
  target = data.aws_iam_policy_document.starter
  values = { json = "{\"Id\":\"starter\"}" }
}

variables {
  shared_region                  = "us-east-1"
  shared_account_id              = "222222222222"
  artifact_bucket_arn            = "arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111"
  artifact_kms_key_arn           = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-000000000001"
  terraform_vars_parameter_arn   = "arn:aws:ssm:eu-west-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars"
  pager_endpoint_parameter_arn   = "arn:aws:ssm:eu-west-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint"
  github_token_secret_arn        = "arn:aws:secretsmanager:eu-west-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf"
  codeconnections_connection_arn = "arn:aws:codeconnections:eu-west-1:111111111111:connection/00000000-0000-0000-0000-000000000002"
  permissions_boundary_arn       = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-boundary"
}

run "roles_carry_their_own_documents_under_t0081s_names" {
  command = apply

  module {
    source = "./modules/prod-pipeline"
  }

  assert {
    condition = jsonencode([aws_iam_role.pipeline.name, aws_iam_role.verify.name, aws_iam_role.deploy.name, aws_iam_role.starter.name]) == jsonencode([
      "zuz-prod-pipeline", "zuz-prod-pipeline-verify", "zuz-prod-pipeline-deploy", "zuz-prod-pipeline-start",
    ])
    error_message = "the role names are the ones T-0081's bucket, key and secret policies compose"
  }

  assert {
    condition     = alltrue([for r in [aws_iam_role.pipeline, aws_iam_role.verify, aws_iam_role.deploy, aws_iam_role.starter] : r.path == "/"])
    error_message = "no path: T-0081 composes role/<name>"
  }

  assert {
    condition = jsonencode([
      aws_iam_role.pipeline.assume_role_policy, aws_iam_role.verify.assume_role_policy, aws_iam_role.deploy.assume_role_policy, aws_iam_role.starter.assume_role_policy,
      ]) == jsonencode([
      "{\"Id\":\"trust_pipeline\"}", "{\"Id\":\"trust_verify\"}", "{\"Id\":\"trust_deploy\"}", "{\"Id\":\"trust_starter\"}",
    ])
    error_message = "each role trusts through its own trust document"
  }

  assert {
    condition = jsonencode([
      [aws_iam_role_policy.pipeline.role, aws_iam_role_policy.pipeline.policy],
      [aws_iam_role_policy.verify.role, aws_iam_role_policy.verify.policy],
      [aws_iam_role_policy.deploy.role, aws_iam_role_policy.deploy.policy],
      [aws_iam_role_policy.starter.role, aws_iam_role_policy.starter.policy],
      ]) == jsonencode([
      ["zuz-prod-pipeline", "{\"Id\":\"pipeline\"}"],
      ["zuz-prod-pipeline-verify", "{\"Id\":\"verify\"}"],
      ["zuz-prod-pipeline-deploy", "{\"Id\":\"deploy\"}"],
      ["zuz-prod-pipeline-start", "{\"Id\":\"starter\"}"],
    ])
    error_message = "each role carries its own permissions document and nothing else is attached"
  }
}

run "pipeline_role_trusts_only_codepipeline_for_this_pipeline_in_this_account" {
  command = apply

  module {
    source = "./modules/prod-pipeline"
  }

  assert {
    condition = (
      length(data.aws_iam_policy_document.trust_pipeline.statement) == 1 &&
      toset(one(data.aws_iam_policy_document.trust_pipeline.statement).actions) == toset(["sts:AssumeRole"]) &&
      jsonencode(one(data.aws_iam_policy_document.trust_pipeline.statement).principals) == jsonencode([{ type = "Service", identifiers = ["codepipeline.amazonaws.com"] }])
    )
    error_message = "one statement: CodePipeline, and no other principal"
  }

  assert {
    condition = jsonencode({ for c in one(data.aws_iam_policy_document.trust_pipeline.statement).condition : c.variable => [c.test, c.values] }) == jsonencode({
      "aws:SourceAccount" = ["StringEquals", ["111111111111"]]
      "aws:SourceArn"     = ["ArnEquals", ["arn:aws:codepipeline:eu-west-1:111111111111:zuz-prod-release"]]
    })
    error_message = "aws:SourceArn is the pipeline's ARN and aws:SourceAccount the account, exact matches only"
  }
}

run "pipeline_role_may_do_exactly_its_job" {
  command = apply

  module {
    source = "./modules/prod-pipeline"
  }

  assert {
    condition = jsonencode({ for s in data.aws_iam_policy_document.pipeline.statement : s.sid => [sort(s.actions), sort(s.resources)] }) == jsonencode({
      ArtifactBucket        = [["s3:GetBucketLocation", "s3:GetBucketVersioning", "s3:ListBucket"], ["arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111"]]
      ArtifactObjects       = [["s3:GetObject", "s3:GetObjectVersion", "s3:PutObject"], ["arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111/*"]]
      ArtifactKey           = [["kms:Decrypt", "kms:GenerateDataKey"], ["arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-000000000001"]]
      Connection            = [["codeconnections:UseConnection"], ["arn:aws:codeconnections:eu-west-1:111111111111:connection/00000000-0000-0000-0000-000000000002"]]
      Builds                = [["codebuild:BatchGetBuilds", "codebuild:StartBuild"], ["arn:aws:codebuild:eu-west-1:111111111111:project/zuz-prod-deploy", "arn:aws:codebuild:eu-west-1:111111111111:project/zuz-prod-verify"]]
      PassBuildRolesToBuild = [["iam:PassRole"], ["arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy", "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify"]]
    })
    error_message = "the artifact bucket and key, the connection, the two projects and PassRole of the two build roles: nothing else, and no SNS without a topic"
  }

  assert {
    condition = jsonencode(one([for s in data.aws_iam_policy_document.pipeline.statement : s.condition if s.sid == "PassBuildRolesToBuild"])) == jsonencode([
      { test = "StringEquals", variable = "iam:PassedToService", values = ["codebuild.amazonaws.com"] },
    ])
    error_message = "the build roles may be passed to CodeBuild only"
  }
}

run "an_approval_topic_adds_publish_on_that_topic_only" {
  command = apply

  module {
    source = "./modules/prod-pipeline"
  }

  variables {
    approval_topic_arn = "arn:aws:sns:eu-west-1:111111111111:zuz-prod-approvals"
  }

  assert {
    condition = jsonencode([for s in data.aws_iam_policy_document.pipeline.statement : [s.actions, s.resources] if s.sid == "ApprovalTopic"]) == jsonencode([
      [["sns:Publish"], ["arn:aws:sns:eu-west-1:111111111111:zuz-prod-approvals"]],
    ])
    error_message = "sns:Publish on the approval topic only"
  }

  assert {
    condition     = length(data.aws_iam_policy_document.pipeline.statement) == 7
    error_message = "the topic adds one statement"
  }
}

run "each_build_role_trusts_only_codebuild_for_its_own_project" {
  command = apply

  module {
    source = "./modules/prod-pipeline"
  }

  assert {
    condition = alltrue([for d in [data.aws_iam_policy_document.trust_verify, data.aws_iam_policy_document.trust_deploy] : (
      length(d.statement) == 1 &&
      toset(one(d.statement).actions) == toset(["sts:AssumeRole"]) &&
      jsonencode(one(d.statement).principals) == jsonencode([{ type = "Service", identifiers = ["codebuild.amazonaws.com"] }])
    )])
    error_message = "one statement each: CodeBuild, and no other principal"
  }

  assert {
    condition = jsonencode({ for c in one(data.aws_iam_policy_document.trust_verify.statement).condition : c.variable => [c.test, c.values] }) == jsonencode({
      "aws:SourceAccount" = ["StringEquals", ["111111111111"]]
      "aws:SourceArn"     = ["ArnEquals", ["arn:aws:codebuild:eu-west-1:111111111111:project/zuz-prod-verify"]]
    })
    error_message = "the verify role is usable only by the verify project"
  }

  assert {
    condition = jsonencode({ for c in one(data.aws_iam_policy_document.trust_deploy.statement).condition : c.variable => [c.test, c.values] }) == jsonencode({
      "aws:SourceAccount" = ["StringEquals", ["111111111111"]]
      "aws:SourceArn"     = ["ArnEquals", ["arn:aws:codebuild:eu-west-1:111111111111:project/zuz-prod-deploy"]]
    })
    error_message = "the deploy role is usable only by the deploy project"
  }
}

run "verify_role_reads_images_the_record_and_the_token_and_writes_only_its_logs_and_artifacts" {
  command = apply

  module {
    source = "./modules/prod-pipeline"
  }

  assert {
    condition = jsonencode({ for s in data.aws_iam_policy_document.verify.statement : s.sid => [sort(s.actions), sort(s.resources)] }) == jsonencode({
      Logs = [["logs:CreateLogStream", "logs:PutLogEvents"], [
        "arn:aws:logs:eu-west-1:111111111111:log-group:/aws/codebuild/zuz-prod-verify",
        "arn:aws:logs:eu-west-1:111111111111:log-group:/aws/codebuild/zuz-prod-verify:*",
      ]]
      ArtifactObjects = [["s3:GetObject", "s3:GetObjectVersion", "s3:PutObject"], ["arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111/*"]]
      ArtifactKey     = [["kms:Decrypt", "kms:GenerateDataKey"], ["arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-000000000001"]]
      # T-1310: club-shared's registry is in the shared region (us-east-1), the pipeline in eu-west-1; the replica is looked up by digest.
      Images = [["ecr:BatchGetImage", "ecr:DescribeImages"], [
        "arn:aws:ecr:us-east-1:222222222222:repository/zuz/admin",
        "arn:aws:ecr:us-east-1:222222222222:repository/zuz/api",
        "arn:aws:ecr:us-east-1:222222222222:repository/zuz/console",
        "arn:aws:ecr:us-east-1:222222222222:repository/zuz/migrate",
        "arn:aws:ecr:us-east-1:222222222222:repository/zuz/worker",
      ]]
      ImagesReplica = [["ecr:DescribeImages"], [
        "arn:aws:ecr:eu-west-1:222222222222:repository/zuz/admin",
        "arn:aws:ecr:eu-west-1:222222222222:repository/zuz/api",
        "arn:aws:ecr:eu-west-1:222222222222:repository/zuz/console",
        "arn:aws:ecr:eu-west-1:222222222222:repository/zuz/migrate",
        "arn:aws:ecr:eu-west-1:222222222222:repository/zuz/worker",
      ]]
      DeployedRecord = [["ssm:GetParameter"], ["arn:aws:ssm:eu-west-1:111111111111:parameter/zuz/prod/deployed-image-tag"]]
      GitHubToken    = [["secretsmanager:GetSecretValue"], ["arn:aws:secretsmanager:eu-west-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf"]]
      Connection     = [["codeconnections:UseConnection"], ["arn:aws:codeconnections:eu-west-1:111111111111:connection/00000000-0000-0000-0000-000000000002"]]
    })
    error_message = "its log group, the artifact bucket and key, the five zuz/* images in the shared account, prod's deployed-image-tag, the token and the connection: nothing else"
  }

  assert {
    condition     = alltrue([for s in data.aws_iam_policy_document.verify.statement : !anytrue([for a in s.actions : startswith(a, "sts:")])])
    error_message = "the verify role assumes no role"
  }

  # T-1310: the source repositories are named in the shared region and nothing else is (the pipeline's region holds only the replica, and
  # that only for DescribeImages). The broken version composed the source ARNs from the pipeline's region (eu-west-1): then BatchGetImage
  # would name the replica and none would name us-east-1.
  assert {
    condition = (
      alltrue([for s in data.aws_iam_policy_document.verify.statement : alltrue([for r in s.resources : !strcontains(r, ":ecr:") || strcontains(r, ":ecr:us-east-1:222222222222:") || (s.sid == "ImagesReplica" && strcontains(r, ":ecr:eu-west-1:222222222222:"))])]) &&
      alltrue([for s in data.aws_iam_policy_document.verify.statement : !contains(s.actions, "ecr:BatchGetImage") || alltrue([for r in s.resources : strcontains(r, ":ecr:us-east-1:")])]) &&
      alltrue([for s in data.aws_iam_policy_document.deploy.statement : alltrue([for r in s.resources : !strcontains(r, ":ecr:")])])
    )
    error_message = "ecr resources are us-east-1, except the replica's describe-only statement in eu-west-1; the deploy role holds none"
  }
}

run "deploy_role_assumes_only_prods_ci_role_and_reads_exactly_the_two_parameters" {
  command = apply

  module {
    source = "./modules/prod-pipeline"
  }

  assert {
    condition = jsonencode({ for s in data.aws_iam_policy_document.deploy.statement : s.sid => [sort(s.actions), sort(s.resources)] }) == jsonencode({
      Logs = [["logs:CreateLogStream", "logs:PutLogEvents"], [
        "arn:aws:logs:eu-west-1:111111111111:log-group:/aws/codebuild/zuz-prod-deploy",
        "arn:aws:logs:eu-west-1:111111111111:log-group:/aws/codebuild/zuz-prod-deploy:*",
      ]]
      ArtifactObjects = [["s3:GetObject", "s3:GetObjectVersion"], ["arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111/*"]]
      ArtifactKey     = [["kms:Decrypt"], ["arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-000000000001"]]
      Parameters = [["ssm:GetParameters"], [
        "arn:aws:ssm:eu-west-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint",
        "arn:aws:ssm:eu-west-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars",
      ]]
      AssumeProdCiRole = [["sts:AssumeRole"], ["arn:aws:iam::222222222222:role/zuz-github-ci-prod"]]
      Connection       = [["codeconnections:UseConnection"], ["arn:aws:codeconnections:eu-west-1:111111111111:connection/00000000-0000-0000-0000-000000000002"]]
    })
    error_message = "its log group, the artifact bucket (read), the two parameters, sts:AssumeRole on the shared account's prod CI role and UseConnection on the connection (T-1302, for the source clone): nothing else"
  }
}

run "starter_role_trusts_exactly_the_handoff_role_and_only_starts_and_reads_the_pipeline" {
  command = apply

  module {
    source = "./modules/prod-pipeline"
  }

  assert {
    condition = (
      length(data.aws_iam_policy_document.trust_starter.statement) == 1 &&
      toset(one(data.aws_iam_policy_document.trust_starter.statement).actions) == toset(["sts:AssumeRole"]) &&
      jsonencode(one(data.aws_iam_policy_document.trust_starter.statement).principals) == jsonencode([
        { type = "AWS", identifiers = ["arn:aws:iam::222222222222:role/zuz-github-prod-handoff"] },
      ])
    )
    error_message = "exactly one AWS principal, the shared account's handoff role: no Federated principal, no wildcard"
  }

  assert {
    condition = jsonencode({ for s in data.aws_iam_policy_document.starter.statement : s.sid => [sort(s.actions), sort(s.resources)] }) == jsonencode({
      StartPipeline = [
        ["codepipeline:GetPipelineExecution", "codepipeline:ListPipelineExecutions", "codepipeline:StartPipelineExecution"],
        ["arn:aws:codepipeline:eu-west-1:111111111111:zuz-prod-release"],
      ]
    })
    error_message = "start, get and list executions on the pipeline, nothing else"
  }
}

run "no_role_can_approve_edit_or_reach_iam" {
  command = apply

  module {
    source = "./modules/prod-pipeline"
  }

  variables {
    approval_topic_arn = "arn:aws:sns:eu-west-1:111111111111:zuz-prod-approvals"
  }

  assert {
    condition = alltrue(flatten([for d in [data.aws_iam_policy_document.pipeline, data.aws_iam_policy_document.verify, data.aws_iam_policy_document.deploy, data.aws_iam_policy_document.starter] : [
      for s in d.statement : [for a in s.actions : !contains([
        "codepipeline:PutApprovalResult", "codepipeline:UpdatePipeline", "codepipeline:DeletePipeline", "codepipeline:RetryStageExecution",
        "codepipeline:OverrideStageCondition", "codebuild:UpdateProject",
      ], a)]
    ]]))
    error_message = "no PutApprovalResult, UpdatePipeline, DeletePipeline, RetryStageExecution, OverrideStageCondition or codebuild:UpdateProject"
  }

  assert {
    condition = alltrue(flatten([for d in [data.aws_iam_policy_document.pipeline, data.aws_iam_policy_document.verify, data.aws_iam_policy_document.deploy, data.aws_iam_policy_document.starter] : [
      for s in d.statement : [for a in s.actions : !strcontains(a, "*") && a != "*"]
    ]]))
    error_message = "no wildcard action anywhere"
  }

  assert {
    condition = alltrue(flatten([for d in [data.aws_iam_policy_document.pipeline, data.aws_iam_policy_document.verify, data.aws_iam_policy_document.deploy, data.aws_iam_policy_document.starter] : [
      for s in d.statement : [for r in s.resources : r != "*"]
    ]]))
    error_message = "no statement on every resource"
  }

  assert {
    condition = (
      jsonencode(flatten([for s in data.aws_iam_policy_document.pipeline.statement : [for a in s.actions : a if startswith(a, "iam:")]])) == jsonencode(["iam:PassRole"]) &&
      alltrue(flatten([for d in [data.aws_iam_policy_document.verify, data.aws_iam_policy_document.deploy, data.aws_iam_policy_document.starter] : [
        for s in d.statement : [for a in s.actions : !startswith(a, "iam:")]
      ]]))
    )
    error_message = "the only iam action is the pipeline role's one PassRole"
  }

  assert {
    condition = alltrue(flatten([for d in [data.aws_iam_policy_document.pipeline, data.aws_iam_policy_document.verify, data.aws_iam_policy_document.deploy, data.aws_iam_policy_document.starter] : [
      for s in d.statement : s.effect == "Allow" || s.effect == null
    ]]))
    error_message = "permission documents only allow; the denies are T-0081's resource policies and T-0085's guard"
  }
}

run "arns_follow_the_name_variables" {
  command = apply

  module {
    source = "./modules/prod-pipeline"
  }

  variables {
    pipeline_name       = "p"
    verify_project_name = "v"
    deploy_project_name = "d"
    verify_role_name    = "vr"
    deploy_role_name    = "dr"
    prod_ci_role_name   = "ci"
    handoff_role_name   = "ho"
  }

  assert {
    condition     = jsonencode(one([for c in one(data.aws_iam_policy_document.trust_pipeline.statement).condition : c.values if c.variable == "aws:SourceArn"])) == jsonencode(["arn:aws:codepipeline:eu-west-1:111111111111:p"])
    error_message = "the pipeline ARN follows pipeline_name"
  }

  assert {
    condition = jsonencode([
      one([for c in one(data.aws_iam_policy_document.trust_verify.statement).condition : c.values if c.variable == "aws:SourceArn"]),
      one([for c in one(data.aws_iam_policy_document.trust_deploy.statement).condition : c.values if c.variable == "aws:SourceArn"]),
    ]) == jsonencode([["arn:aws:codebuild:eu-west-1:111111111111:project/v"], ["arn:aws:codebuild:eu-west-1:111111111111:project/d"]])
    error_message = "the project ARNs follow the project names"
  }

  assert {
    condition = (
      jsonencode(sort(one([for s in data.aws_iam_policy_document.pipeline.statement : s.resources if s.sid == "PassBuildRolesToBuild"]))) == jsonencode(["arn:aws:iam::111111111111:role/dr", "arn:aws:iam::111111111111:role/vr"]) &&
      jsonencode(one([for s in data.aws_iam_policy_document.deploy.statement : s.resources if s.sid == "AssumeProdCiRole"])) == jsonencode(["arn:aws:iam::222222222222:role/ci"]) &&
      jsonencode(one(one(data.aws_iam_policy_document.trust_starter.statement).principals).identifiers) == jsonencode(["arn:aws:iam::222222222222:role/ho"])
    )
    error_message = "the role ARNs follow the role names"
  }
}

# T-1328: the three roles may use the source connection only for this repository.
run "the_three_roles_use_the_connection_only_for_this_repository" {
  command = apply

  module {
    source = "./modules/prod-pipeline"
  }

  variables {
    github_repository = "example-org/example-repo"
  }

  assert {
    condition = alltrue([for d in [data.aws_iam_policy_document.pipeline, data.aws_iam_policy_document.verify, data.aws_iam_policy_document.deploy] :
      jsonencode([for s in d.statement : s.condition if s.sid == "Connection"]) == jsonencode([[
        { test = "StringEquals", variable = "codeconnections:FullRepositoryId", values = ["example-org/example-repo"] },
      ]])
    ])
    error_message = "each Connection statement carries exactly one condition: StringEquals codeconnections:FullRepositoryId = var.github_repository (a non-default value here, so it is not a literal)"
  }

  assert {
    condition = alltrue([for d in [data.aws_iam_policy_document.pipeline, data.aws_iam_policy_document.verify, data.aws_iam_policy_document.deploy] :
      jsonencode([for s in d.statement : [s.actions, s.resources] if s.sid == "Connection"]) == jsonencode([[
        ["codeconnections:UseConnection"], [var.codeconnections_connection_arn],
      ]])
    ])
    error_message = "action and resource of the Connection statements are unchanged"
  }

  assert {
    condition = alltrue([for d in [data.aws_iam_policy_document.pipeline, data.aws_iam_policy_document.verify, data.aws_iam_policy_document.deploy] :
      length([for s in d.statement : s if length(s.condition) > 0 && s.sid != "Connection" && s.sid != "PassBuildRolesToBuild"]) == 0
    ])
    error_message = "no statement other than Connection (and the existing PassRole one) gained a condition"
  }
}

# ---- T-1315: the roles' permissions boundary -----------------------------------------------------------------------------------
# Every role carries zuz-prod-pipeline-boundary (created by envs/prod), not zuz-prod-boundary: that one's pipeline guard denies what these
# roles do (start the pipeline and its builds, write the artifact bucket). The root composes the ARN from partition, account and name.

run "every_pipeline_role_carries_the_pipeline_boundary" {
  command = apply

  module {
    source = "./modules/prod-pipeline"
  }

  assert {
    condition = alltrue([
      for r in [aws_iam_role.pipeline, aws_iam_role.verify, aws_iam_role.deploy, aws_iam_role.starter] :
      r.permissions_boundary == "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-boundary"
    ])
    error_message = "the pipeline service, verify build, deploy build and starter roles all have permissions_boundary = zuz-prod-pipeline-boundary"
  }

  assert {
    condition     = aws_iam_role.pipeline.name != "" && length(regexall("(?m)^resource \"aws_iam_role\" \"", file("modules/prod-pipeline/iam.tf"))) == 4 && length(regexall("permissions_boundary\\s+= var.permissions_boundary_arn", file("modules/prod-pipeline/iam.tf"))) == 4
    error_message = "the module creates exactly four roles and each sets the boundary; a role added without it fails here"
  }

  # No literal account id in the root that composes the ARN.
  assert {
    condition     = aws_iam_role.pipeline.name != "" && !can(regex("[0-9]{12}", file("envs/prod-pipeline/main.tf"))) && strcontains(file("envs/prod-pipeline/main.tf"), "arn:$${data.aws_partition.current.partition}:iam::$${var.prod_account_id}:policy/$${local.pipeline_boundary_name}")
    error_message = "the root composes the boundary's ARN from the partition, var.prod_account_id and the name, with no literal account id"
  }
}

# zuz-prod-boundary is the wrong boundary for these roles: the module refuses it (and any other policy).
run "the_module_refuses_zuz_prod_boundary" {
  command = plan

  module {
    source = "./modules/prod-pipeline"
  }

  variables {
    permissions_boundary_arn = "arn:aws:iam::111111111111:policy/zuz-prod-boundary"
  }

  expect_failures = [var.permissions_boundary_arn]
}

# ---- T-1315: every grant of the four roles is inside the pipeline boundary --------------------------------------------------------
# tests/prod-iam-boundary.tftest.hcl judges these grants (output role_grants) against the rendering of zuz-prod-pipeline-boundary with the
# fence evaluator, and shows that zuz-prod-boundary itself would deny some of them.

run "role_grants_are_listed_for_the_boundary_test" {
  command = apply

  module {
    source = "./modules/prod-pipeline"
  }

  assert {
    condition     = toset([for g in output.role_grants : g.role]) == toset(["pipeline", "verify", "deploy", "starter"]) && alltrue([for g in output.role_grants : g.effect == "Allow"])
    error_message = "role_grants lists Allow statements of all four roles' documents"
  }
}

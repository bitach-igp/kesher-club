# Checks for modules/prod-pipeline (T-0096): the pipeline (no trigger, Source -> Verify -> Approve -> Deploy), the two CodeBuild
# projects under T-0084's roles with their log groups, and the inline buildspecs read back as decoded YAML: a literal PATH first, the
# scripts embedded verbatim, nothing of the revision, no phase that continues on failure. Mock provider: nothing reaches AWS.

mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111" }
  }
  mock_data "aws_region" {
    defaults = { name = "us-east-1" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
  }
}

variables {
  shared_account_id              = "222222222222"
  staging_account_id             = "333333333333"
  artifact_bucket_arn            = "arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111"
  artifact_kms_key_arn           = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001"
  terraform_vars_parameter_arn   = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars"
  pager_endpoint_parameter_arn   = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint"
  github_token_secret_arn        = "arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf"
  codeconnections_connection_arn = "arn:aws:codeconnections:us-east-1:111111111111:connection/00000000-0000-0000-0000-000000000002"
}

run "pipeline_is_started_only_by_hand_and_runs_source_verify_approve_deploy" {
  command = apply

  module {
    source = "./modules/prod-pipeline"
  }

  assert {
    condition = (aws_codepipeline.this.pipeline_type == "V2" && aws_codepipeline.this.execution_mode == "SUPERSEDED" &&
    length(aws_codepipeline.this.trigger) == 0 && aws_codepipeline.this.role_arn == "arn:aws:iam::111111111111:role/${aws_iam_role.pipeline.name}")
    error_message = "V2, SUPERSEDED, no trigger block, T-0084's pipeline role"
  }

  assert {
    condition = jsonencode([for s in aws_codepipeline.this.artifact_store : [s.type, s.location, s.encryption_key[0].type, s.encryption_key[0].id]]) == jsonencode([
      ["S3", "zuz-prod-pipeline-artifacts-111111111111", "KMS", "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001"],
    ])
    error_message = "the artifact store is T-0081's bucket and key"
  }

  assert {
    condition = (jsonencode([for s in aws_codepipeline.this.stage : s.name]) == jsonencode(["Source", "Verify", "Approve", "Deploy"]) &&
    jsonencode([for v in aws_codepipeline.this.variable : v.name]) == jsonencode(["IMAGE_TAG", "STAGING_RUN_URL"]))
    error_message = "stages Source, Verify, Approve, Deploy in order; variables IMAGE_TAG and STAGING_RUN_URL"
  }

  assert {
    condition = jsonencode(aws_codepipeline.this.stage[0].action[0].configuration) == jsonencode({
      BranchName       = "main", ConnectionArn = var.codeconnections_connection_arn, DetectChanges = "false",
      FullRepositoryId = "bitach-igp/zuzime", OutputArtifactFormat = "CODEBUILD_CLONE_REF",
    }) && aws_codepipeline.this.stage[0].action[0].provider == "CodeStarSourceConnection"
    error_message = "the source detects no changes (it cannot start the pipeline) and is a full clone of main through the connection"
  }

  assert {
    condition = (aws_codepipeline.this.stage[1].action[0].namespace == "Verify" &&
      aws_codepipeline.this.stage[1].action[0].configuration.ProjectName == "zuz-prod-verify" &&
    aws_codepipeline.this.stage[3].action[0].configuration.ProjectName == "zuz-prod-deploy")
    error_message = "Verify declares the Verify namespace and runs the verify project; Deploy runs the deploy project"
  }
}

run "approval_links_the_diff_and_fits_the_action_value_limit" {
  command = apply

  module {
    source = "./modules/prod-pipeline"
  }

  assert {
    condition = (length(aws_codepipeline.this.stage[2].action) == 1 && aws_codepipeline.this.stage[2].action[0].name == "Approve" &&
      aws_codepipeline.this.stage[2].action[0].category == "Approval" && aws_codepipeline.this.stage[2].action[0].provider == "Manual" &&
    aws_codepipeline.this.stage[2].action[0].configuration.ExternalEntityLink == "#{Verify.COMPARE_URL}")
    error_message = "one manual approval, Approve/Approve (the approver policy's resource), linking the compare URL"
  }

  assert {
    condition = alltrue([for v in ["#{Verify.PROD_COMMIT}", "#{Verify.PROPOSED_COMMIT}", "#{Verify.IMAGE_TAG}", "#{Verify.SENSITIVE_PATHS}", "#{Verify.PROVENANCE}", "#{Verify.VERIFY_LOG_URL}"] :
    strcontains(aws_codepipeline.this.stage[2].action[0].configuration.CustomData, v)]) && !strcontains(aws_codepipeline.this.stage[2].action[0].configuration.CustomData, "IMAGE_DIGESTS")
    error_message = "the approval names the commits, the tag, the sensitive paths, the provenance and the Verify log, not the digests"
  }

  # Declared, and with every variable at its longest value once Verify has passed: tag 16, commits 40, sensitive paths 58, the
  # longest PROVENANCE verify.sh writes (its rollback line, 132; the counts line is shorter below a million commits), a build URL 300.
  assert {
    condition = length(aws_codepipeline.this.stage[2].action[0].configuration.CustomData) <= 1000 && length(replace(replace(replace(replace(replace(
      aws_codepipeline.this.stage[2].action[0].configuration.CustomData,
      "#{Verify.IMAGE_TAG}", format("%16s", "")), "/#\\{Verify\\.(PROD|PROPOSED)_COMMIT\\}/", format("%40s", "")),
      "#{Verify.SENSITIVE_PATHS}", format("%58s", "")), "#{Verify.PROVENANCE}", format("%132s", "")),
    "#{Verify.VERIFY_LOG_URL}", format("%300s", ""))) <= 1000
    error_message = "CustomData is at most 1000 characters, declared and resolved"
  }

  assert {
    condition = (jsondecode(aws_codepipeline.this.stage[3].action[0].configuration.EnvironmentVariables) == [
      { name = "IMAGE_TAG", value = "#{Verify.IMAGE_TAG}", type = "PLAINTEXT" },
      { name = "PROD_COMMIT", value = "#{Verify.PROD_COMMIT}", type = "PLAINTEXT" },
      { name = "IMAGE_DIGESTS", value = "#{Verify.IMAGE_DIGESTS}", type = "PLAINTEXT" },
    ] && length(aws_codepipeline.this.stage[3].action[0].configuration.EnvironmentVariables) <= 1000)
    error_message = "Deploy passes Verify's IMAGE_TAG, PROD_COMMIT and IMAGE_DIGESTS, in at most 1000 characters as declared"
  }

  # The starter sets the pipeline variables and CodePipeline substitutes without escaping: a quote in IMAGE_TAG would add environment
  # variables (BASH_ENV, MIN_AGE, REVIEW_STATUS_CREATOR) to a build, or rewrite the approval text. No action reads one.
  assert {
    condition = (!strcontains(jsonencode([for st in aws_codepipeline.this.stage : [for a in st.action : a.configuration]]), "#{variables.") &&
    jsonencode(aws_codepipeline.this.stage[1].action[0].configuration) == jsonencode({ ProjectName = "zuz-prod-verify" }))
    error_message = "no action configuration names a pipeline variable; Verify gets no action environment variables"
  }
}

run "verify_buildspec_runs_only_verify_sh_from_a_fixed_path" {
  command = apply

  module {
    source = "./modules/prod-pipeline"
  }

  assert {
    condition     = yamldecode(aws_codebuild_project.verify.source[0].buildspec).env.exported-variables == ["IMAGE_TAG", "PROD_COMMIT", "PROPOSED_COMMIT", "COMPARE_URL", "SENSITIVE_PATHS", "PROVENANCE", "IMAGE_DIGESTS", "VERIFY_LOG_URL"]
    error_message = "exactly the eight exported variables"
  }

  assert {
    condition = yamldecode(aws_codebuild_project.verify.source[0].buildspec).phases.build.commands == [
      "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\nexport PATH\n",
      "export IMAGE_TAG=\"sha-$${CODEBUILD_RESOLVED_SOURCE_VERSION:0:12}\"",
      "ZUZ_VERIFY_EXPORTS=\"$(mktemp -d /tmp/zuz-verify.XXXXXX)/exports\"",
      "(\nset -- \"$ZUZ_VERIFY_EXPORTS\"\n${chomp(file("./modules/prod-pipeline/scripts/verify.sh"))}\n)\n",
      ". \"$ZUZ_VERIFY_EXPORTS\"",
      "IMAGE_DIGESTS=\"$(jq -r 'to_entries | map(\"\\(.key)=\\(.value)\") | join(\",\")' <<<\"$IMAGE_DIGESTS\")\"",
      "[[ \"$IMAGE_DIGESTS\" =~ ^admin=sha256:[0-9a-f]{64},api=sha256:[0-9a-f]{64},console=sha256:[0-9a-f]{64},migrate=sha256:[0-9a-f]{64},worker=sha256:[0-9a-f]{64}$ ]]\n",
      "[[ \"$IMAGE_TAG\" =~ ^sha-[0-9a-f]{12}$ && \"$PROD_COMMIT\" =~ ^([0-9a-f]{40}|none)$ && \"$PROPOSED_COMMIT\" =~ ^[0-9a-f]{40}$ ]]\n",
      "export VERIFY_LOG_URL=\"$CODEBUILD_BUILD_URL\"",
    ]
    error_message = "literal PATH first; the tag from the resolved commit; verify.sh verbatim, writing under mktemp -d /tmp/zuz-verify.*; its exports sourced; the digests re-encoded and checked, the substituted exports checked quote-free; the log URL"
  }

  # Outside the embedded script (whose SENSITIVE_PATHS list names infra/ and tools/ as diff prefixes), no path of the revision.
  assert {
    condition = length(regexall("tools/|infra/|package\\.json|node_modules|CODEBUILD_SRC_DIR", replace(join("\n", yamldecode(aws_codebuild_project.verify.source[0].buildspec).phases.build.commands),
    chomp(file("./modules/prod-pipeline/scripts/verify.sh")), ""))) == 0
    error_message = "the verify buildspec names no file of the revision"
  }
}

run "deploy_buildspec_runs_the_gate_first_then_refuses" {
  command = apply

  module {
    source = "./modules/prod-pipeline"
  }

  assert {
    condition = yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands == [
      "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\nexport PATH\n(\n${chomp(file("./modules/prod-pipeline/scripts/gate.sh"))}\n)\n",
      "echo \"DEPLOY REFUSED: the deploy body is T-1302; nothing was deployed\"\nexit 1\n",
    ]
    error_message = "the first command fixes PATH and runs gate.sh verbatim; the only other command refuses and exits non-zero"
  }

  assert {
    condition = length(regexall("tools/|infra/|package\\.json|node_modules|CODEBUILD_SRC_DIR", replace(join("\n", yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands),
    chomp(file("./modules/prod-pipeline/scripts/gate.sh")), ""))) == 0
    error_message = "the deploy buildspec names no file of the revision"
  }

  # Both buildspecs: one build phase (CodeBuild runs post_build and finally after a failed build), aborting on failure, shell bash.
  assert {
    condition = alltrue([for b in [aws_codebuild_project.verify.source[0].buildspec, aws_codebuild_project.deploy.source[0].buildspec] : (
      keys(yamldecode(b).phases) == ["build"] && keys(yamldecode(b).phases.build) == ["commands", "on-failure"] &&
      yamldecode(b).phases.build.on-failure == "ABORT" && yamldecode(b).env.shell == "bash" && !strcontains(b, "CONTINUE")
    )])
    error_message = "only a build phase, on-failure ABORT, no finally, no post_build, no CONTINUE"
  }
}

run "projects_run_as_t0084s_roles_with_their_logs_and_variables" {
  command = apply

  module {
    source = "./modules/prod-pipeline"
  }

  assert {
    condition = (aws_codebuild_project.verify.service_role == "arn:aws:iam::111111111111:role/${aws_iam_role.verify.name}" && aws_codebuild_project.deploy.service_role == "arn:aws:iam::111111111111:role/${aws_iam_role.deploy.name}" &&
    aws_codebuild_project.verify.source[0].type == "CODEPIPELINE" && aws_codebuild_project.deploy.source[0].type == "CODEPIPELINE")
    error_message = "each project runs as its T-0084 role, sourced from the pipeline with an inline buildspec"
  }

  assert {
    condition = jsonencode({ for p in [aws_codebuild_project.verify, aws_codebuild_project.deploy] : p.name => {
      for v in p.environment[0].environment_variable : v.name => [v.type, v.value] if v.type != "PLAINTEXT" } }) == jsonencode({
      zuz-prod-verify = { GITHUB_TOKEN = ["SECRETS_MANAGER", var.github_token_secret_arn] }
      zuz-prod-deploy = { TERRAFORM_VARS = ["PARAMETER_STORE", "/zuz/prod/pipeline/terraform-vars"], TF_VAR_pager_endpoint = ["PARAMETER_STORE", "/zuz/prod/pipeline/pager-endpoint"] }
    })
    error_message = "verify gets the GitHub token secret and no parameter; deploy gets the two parameters and no secret"
  }

  assert {
    condition = jsonencode({ for p in [aws_codebuild_project.verify, aws_codebuild_project.deploy] : p.name => {
      for v in p.environment[0].environment_variable : v.name => v.value if v.type == "PLAINTEXT" } }) == jsonencode({
      zuz-prod-verify = { AWS_REGION = "us-east-1", GITHUB_REPOSITORY = "bitach-igp/zuzime", REVIEW_STATUS_CREATOR = "zuz-autopilot[bot]", SHARED_ACCOUNT_ID = "222222222222" }
      zuz-prod-deploy = {
        AWS_REGION       = "us-east-1", GITHUB_REPOSITORY = "bitach-igp/zuzime", PROD_ACCOUNT_ID = "111111111111",
        PROD_CI_ROLE_ARN = "arn:aws:iam::222222222222:role/zuz-github-ci-prod", SHARED_ACCOUNT_ID = "222222222222", STAGING_ACCOUNT_ID = "333333333333", WAIT_FOR_SOAK = "1"
      }
    })
    error_message = "the plaintext variables the scripts need, and nothing else"
  }

  assert {
    condition = (jsonencode({ for k, g in aws_cloudwatch_log_group.build : k => g.name }) == jsonencode({ deploy = "/aws/codebuild/zuz-prod-deploy", verify = "/aws/codebuild/zuz-prod-verify" }) &&
      aws_codebuild_project.verify.logs_config[0].cloudwatch_logs[0].group_name == "/aws/codebuild/zuz-prod-verify" &&
      aws_codebuild_project.deploy.logs_config[0].cloudwatch_logs[0].group_name == "/aws/codebuild/zuz-prod-deploy" &&
    aws_cloudwatch_log_group.build["verify"].retention_in_days >= 7 && aws_cloudwatch_log_group.build["deploy"].retention_in_days > 0)
    error_message = "each project logs to /aws/codebuild/<name> (T-0084's Logs grants); the verify log outlives the 7-day approval timeout"
  }

  assert {
    condition = (aws_codebuild_project.deploy.build_timeout >= 240 && alltrue([for p in [aws_codebuild_project.verify, aws_codebuild_project.deploy] :
    !p.environment[0].privileged_mode && p.environment[0].image == "aws/codebuild/standard:7.0"]))
    error_message = "deploy timeout at least 240 minutes; unprivileged; the versioned image"
  }
}

run "provenance_inputs_reach_verify" {
  command = plan

  module {
    source = "./modules/prod-pipeline"
  }

  variables {
    review_status_creator       = "zuz-autopilot-test[bot]"
    provenance_since_commit     = "0123456789abcdef0123456789abcdef01234567"
    provenance_accepted_commits = ["1111111111111111111111111111111111111111", "2222222222222222222222222222222222222222"]
  }

  assert {
    condition = jsonencode({ for v in aws_codebuild_project.verify.environment[0].environment_variable : v.name => v.value if startswith(v.name, "PROVENANCE") || v.name == "REVIEW_STATUS_CREATOR" }) == jsonencode({
      PROVENANCE_ACCEPTED_COMMITS = "1111111111111111111111111111111111111111 2222222222222222222222222222222222222222"
      PROVENANCE_SINCE_COMMIT     = "0123456789abcdef0123456789abcdef01234567"
      REVIEW_STATUS_CREATOR       = "zuz-autopilot-test[bot]"
    })
    error_message = "the module's provenance inputs reach the verify project"
  }
}

run "empty_review_status_creator_fails_the_plan" {
  command = plan
  module {
    source = "./modules/prod-pipeline"
  }
  variables {
    review_status_creator = ""
  }
  expect_failures = [aws_codebuild_project.verify]
}

run "unset_review_status_creator_fails_the_plan" {
  command = plan
  module {
    source = "./modules/prod-pipeline"
  }
  variables {
    review_status_creator = null
  }
  expect_failures = [aws_codebuild_project.verify]
}

run "log_retention_below_the_approval_timeout_is_refused" {
  command = plan
  module {
    source = "./modules/prod-pipeline"
  }
  variables {
    log_retention_in_days = 5
  }
  expect_failures = [var.log_retention_in_days]
}

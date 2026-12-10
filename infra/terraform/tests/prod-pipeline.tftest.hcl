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
    defaults = { name = "eu-west-1" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{}" }
  }
  # T-1315: envs/prod-pipeline reads zuz-prod-pipeline-boundary (created by envs/prod).
  mock_data "aws_iam_policy" {
    defaults = { name = "zuz-prod-pipeline-boundary" }
  }
}

variables {
  shared_region                  = "us-east-1"
  shared_account_id              = "222222222222"
  staging_account_id             = "333333333333"
  artifact_bucket_arn            = "arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111"
  artifact_kms_key_arn           = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001"
  terraform_vars_parameter_arn   = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/terraform-vars"
  pager_endpoint_parameter_arn   = "arn:aws:ssm:us-east-1:111111111111:parameter/zuz/prod/pipeline/pager-endpoint"
  github_token_secret_arn        = "arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf"
  codeconnections_connection_arn = "arn:aws:codeconnections:us-east-1:111111111111:connection/00000000-0000-0000-0000-000000000002"
  permissions_boundary_arn       = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-boundary"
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

run "deploy_buildspec_runs_the_gate_then_the_record_check_then_deploy_sh" {
  command = apply

  module {
    source = "./modules/prod-pipeline"
  }

  # The first command fixes PATH and runs gate.sh verbatim, with nothing before it; record.sh is the second, verbatim, before any file of the
  # revision runs; the refusal T-0096 left in its place is gone.
  assert {
    condition = (yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands[0] ==
    "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\nexport PATH\n(\n${chomp(file("./modules/prod-pipeline/scripts/gate.sh"))}\n)\n")
    error_message = "the first command fixes PATH and runs gate.sh verbatim, with nothing before it"
  }

  assert {
    condition = (yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands[1] ==
    "(\nset -- \"$CODEBUILD_SRC_DIR/infra/terraform/envs/prod/digests.auto.tfvars.json\"\n${chomp(file("./modules/prod-pipeline/scripts/record.sh"))}\n)\n")
    error_message = "the second command runs record.sh verbatim, writing envs/prod's digests file"
  }

  assert {
    condition = (!strcontains(aws_codebuild_project.deploy.source[0].buildspec, "DEPLOY REFUSED: the deploy body is T-1302") &&
    length(regexall("tools/", join("\n", slice(yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands, 0, 2)))) == length(regexall("tools/", "${file("./modules/prod-pipeline/scripts/gate.sh")}${file("./modules/prod-pipeline/scripts/record.sh")}")))
    error_message = "the T-0096 refusal is gone, and the gate and record commands name no tools/ path of their own"
  }

  # Relative order, by the position of each marker's first occurrence in the build commands: the Terraform check, then the removal of stray
  # tfvars, the variables, the profiles, the prod-account check, check-account, and deploy.sh's phases in T-0079's order with the guarded-set
  # check between init and mark.
  assert {
    condition = alltrue([for p in [
      ["sha256sum -c -", "-maxdepth 1"], ["-maxdepth 1", "> deploy.auto.tfvars"], ["> deploy.auto.tfvars", "configure-profiles.sh\" --codebuild"],
      ["configure-profiles.sh\" --codebuild", "export AWS_PROFILE=ci"], ["export AWS_PROFILE=ci", "sts get-caller-identity --profile deploy --query"],
      ["sts get-caller-identity --profile deploy --query", "check-account.sh\" deploy.auto.tfvars"], ["check-account.sh\" deploy.auto.tfvars", "deploy.sh\" previous"],
      ["deploy.sh\" previous", "deploy.sh\" init"], ["deploy.sh\" init", "terraform show -json"], ["terraform show -json", "deploy.sh\" mark"],
      ["deploy.sh\" mark", "deploy.sh\" migrate-plan"], ["deploy.sh\" migrate-plan", "deploy.sh\" migrate-apply"], ["deploy.sh\" migrate-apply", "deploy.sh\" migrate-run"],
      ["deploy.sh\" migrate-run", "deploy.sh\" plan"], ["deploy.sh\" plan", "deploy.sh\" apply"], ["deploy.sh\" apply", "deploy.sh\" services"],
      ["deploy.sh\" services", "deploy.sh\" smoke"], ["deploy.sh\" smoke", "deploy.sh\" record"],
    ] : length(split(p[0], join("\n", yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands))[0]) < length(split(p[1], join("\n", yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands))[0]) && strcontains(join("\n", yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands), p[0]) && strcontains(join("\n", yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands), p[1])])
    error_message = "sha256 check, stray tfvars removed, variables written, profiles, sts check, check-account, previous, init, the guarded-set check, mark, migrate-plan, migrate-apply, migrate-run, plan, apply, services, smoke, record: in that order"
  }

  # The guarded-set check is guard.sh verbatim, run on a plan kept outside the revision's tree, never on a file the revision could have planted.
  assert {
    condition = (strcontains(join("\n", yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands), "set -- \"$dir/guard-plan.json\"\n${chomp(file("./modules/prod-pipeline/scripts/guard.sh"))}\n") &&
    strcontains(join("\n", yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands), "dir=\"$(mktemp -d /tmp/zuz-guard.XXXXXX)\"") && !strcontains(join("\n", yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands), "check-plan.sh\" --refuse-guarded"))
    error_message = "the guarded-set check runs the embedded guard.sh on a plan under mktemp; the revision's check-plan.sh does not decide it"
  }

  assert {
    condition = (anytrue([for c in yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands : strcontains(c, "ENVIRONMENT=prod") && strcontains(c, "TAG=\"$IMAGE_TAG\"")]) &&
      anytrue([for c in yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands : startswith(c, "DIGESTS=\"$(jq -c .image_digests ") && strcontains(c, "envs/prod/digests.auto.tfvars.json")]) &&
    length(split("DIGESTS=\"$(jq", join("\n", yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands))[0]) < length(split("configure-profiles.sh", join("\n", yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands))[0]))
    error_message = "ENVIRONMENT=prod, TAG from IMAGE_TAG, and DIGESTS from the digests file record.sh accepted, set before the profiles"
  }

  # No file of the revision is named but the prod root and the deploy scripts (smoke runs through deploy.sh).
  assert {
    condition = alltrue([for p in regexall("(?:tools|infra)/[A-Za-z0-9_./-]+", replace(replace(replace(join("\n", yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands),
      chomp(file("./modules/prod-pipeline/scripts/gate.sh")), ""), chomp(file("./modules/prod-pipeline/scripts/record.sh")), ""), chomp(file("./modules/prod-pipeline/scripts/guard.sh")), "")) :
    contains(["infra/terraform/envs/prod", "infra/terraform/envs/prod/digests.auto.tfvars.json", "tools/release/deploy/configure-profiles.sh", "tools/release/deploy/deploy.sh", "tools/release/deploy/check-account.sh"], p)])
    error_message = "the deploy buildspec names no file of the revision but envs/prod and tools/release/deploy's three scripts"
  }

  # Terraform: a pinned download, its SHA256 checked (and the build failed on a mismatch, under set -e) before it is unpacked, and before any
  # command that runs terraform (the first deploy.sh phase or terraform command comes after it, asserted above by the order).
  assert {
    condition = anytrue([for c in yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands : (
      strcontains(c, "set -euo pipefail") &&
      strcontains(c, "base=\"https://releases.hashicorp.com/terraform/1.9.8\"") && strcontains(c, "zip=\"terraform_1.9.8_linux_amd64.zip\"") &&
      strcontains(c, "186e0145f5e5f2eb97cbd785bc78f21bae4ef15119349f6ad4fa535b83b10df8  $dir/terraform.zip") &&
      length(split("curl", c)[0]) < length(split("sha256sum -c -", c)[0]) && length(split("sha256sum -c -", c)[0]) < length(split("unzip", c)[0]) &&
      length(split("unzip", c)[0]) < length(split("install -m 0755", c)[0]))
    ])
    error_message = "the zip is downloaded from releases.hashicorp.com at the pinned version, checked with sha256sum -c under set -e, then unzipped and installed"
  }

  # T-1327 (key: HashiCorp's, fingerprint C874 011F 0AB4 0511 0D02 1055 3436 5D94 72D7 468F, expiry 2030-03-01): the pinned hash is trusted only after HashiCorp's signature on SHA256SUMS verifies against the embedded key (never fetched).
  assert {
    condition = anytrue([for c in yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands : (
      strcontains(c, "set -euo pipefail") &&
      strcontains(c, "sums=\"terraform_1.9.8_SHA256SUMS\"") && strcontains(c, "$sums.72D7468F.sig\"") &&
      length(regexall("--proto =https --tlsv1.2", c)) == 3 &&
      strcontains(c, "GNUPGHOME=\"$(mktemp -d /tmp/zuz-gnupg.XXXXXX)\"") &&
      strcontains(c, "<<'ZUZ_HASHICORP_KEY'\n${chomp(file("./modules/prod-pipeline/keys/hashicorp-security.asc"))}\nZUZ_HASHICORP_KEY\n") &&
      startswith(file("./modules/prod-pipeline/keys/hashicorp-security.asc"), "-----BEGIN PGP PUBLIC KEY BLOCK-----") &&
      length(regexall("BEGIN PGP PUBLIC KEY BLOCK", c)) == 1 &&
      !strcontains(c, "pgp-key.txt") && !strcontains(c, "--recv-keys") && !strcontains(c, "keyserver") &&
      strcontains(c, "[ \"$fpr\" = \"C874011F0AB405110D02105534365D9472D7468F\" ] || { echo \"DEPLOY REFUSED:") &&
      strcontains(c, "gpg --batch --with-colons --fingerprint") &&
      strcontains(c, "grep -Fxq \"186e0145f5e5f2eb97cbd785bc78f21bae4ef15119349f6ad4fa535b83b10df8  $zip\" \"$dir/$sums\" || { echo \"DEPLOY REFUSED:") &&
      strcontains(c, "[ \"$(gpg --batch --with-colons --list-keys | grep -c '^pub:')\" = 1 ] || { echo \"DEPLOY REFUSED:") &&
      strcontains(c, "status=\"$(gpg --batch --status-fd 1 --verify \"$dir/$sums.72D7468F.sig\" \"$dir/$sums\" 2> /dev/null)\" || { echo \"DEPLOY REFUSED:") &&
      strcontains(c, "printf '%s\\n' \"$status\" | grep -Eq '^\\[GNUPG:\\] VALIDSIG .* C874011F0AB405110D02105534365D9472D7468F$' || { echo \"DEPLOY REFUSED:") &&
      # T-1342: an expired or revoked signing key, or no GOODSIG, is refused (gpg exits 0 and prints VALIDSIG for an expired key); each check reads the captured status only and exits inside the subshell.
      strcontains(c, "if printf '%s\\n' \"$status\" | grep -Eq '^\\[GNUPG:\\] EXPKEYSIG '; then echo \"DEPLOY REFUSED: $sums is signed by an expired HashiCorp key (EXPKEYSIG); replace keys/hashicorp-security.asc (docs/setup/prod-pipeline.md, Dated reminders).\"; exit 1; fi") &&
      strcontains(c, "if printf '%s\\n' \"$status\" | grep -Eq '^\\[GNUPG:\\] REVKEYSIG '; then echo \"DEPLOY REFUSED: $sums is signed by a revoked HashiCorp key (REVKEYSIG).\"; exit 1; fi") &&
      strcontains(c, "if ! printf '%s\\n' \"$status\" | grep -Eq '^\\[GNUPG:\\] GOODSIG '; then echo \"DEPLOY REFUSED: gpg reported no GOODSIG for $sums.\"; exit 1; fi") &&
      length(regexall("--status-fd 1 --verify", c)) == 1 && length(regexall("gpg --batch --status-fd", c)) == 1 &&
      length(split("--status-fd 1 --verify", c)[0]) < length(split("EXPKEYSIG", c)[0]) &&
      length(split("EXPKEYSIG", c)[0]) < length(split("REVKEYSIG '", c)[0]) &&
      length(split("REVKEYSIG '", c)[0]) < length(split("GOODSIG '", c)[0]) &&
      length(split("GOODSIG '", c)[0]) < length(split("VALIDSIG", c)[0]) &&
      strcontains(c, "command -v gpg > /dev/null || { echo \"DEPLOY REFUSED:") && !strcontains(c, "apt-get") && !strcontains(c, "|| true") && !strcontains(c, "|| :") &&
      strcontains(replace(file("./modules/prod-pipeline/keys/hashicorp-security.asc"), "\n", ""), "BMh0AR8KtAURDQIQVTQ2XZRy10aP") &&
      length(split("command -v gpg", c)[0]) < length(split("curl", c)[0]) &&
      length(split("curl", c)[0]) < length(split("--import", c)[0]) &&
      length(split("--import", c)[0]) < length(split("--with-colons --fingerprint", c)[0]) &&
      length(split("--with-colons --fingerprint", c)[0]) < length(split("--status-fd 1 --verify", c)[0]) &&
      length(split("--status-fd 1 --verify", c)[0]) < length(split("grep -Fxq", c)[0]) &&
      length(split("grep -Fxq", c)[0]) < length(split("sha256sum -c -", c)[0]) &&
      length(split("sha256sum -c -", c)[0]) < length(split("unzip", c)[0]) &&
      length(split("unzip", c)[0]) < length(split("install -m 0755", c)[0]))
    ])
    error_message = "gpg --verify of SHA256SUMS.72D7468F.sig under the embedded key and fingerprint, the pinned line in SHA256SUMS, then sha256sum -c, unzip, install"
  }

  assert {
    condition = (length(split("sha256sum -c -", join("\n", yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands))[0]) < length(split("terraform plan", join("\n", yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands))[0]) &&
      length(split("sha256sum -c -", join("\n", yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands))[0]) < length(split("deploy.sh\" ", join("\n", yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands))[0]) &&
      anytrue([for c in yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands : strcontains(c, "> deploy.auto.tfvars") && strcontains(c, "$TERRAFORM_VARS")]) &&
      !strcontains(join("\n", yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands), "set -x") && !strcontains(join("\n", yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands), "echo \"$TERRAFORM_VARS") &&
    strcontains(join("\n", yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.commands), "-name 'terraform.tfvars.json' \\) ! -name digests.auto.tfvars.json -delete"))
    error_message = "the checksum is checked before any terraform command; TERRAFORM_VARS is written to deploy.auto.tfvars without printing; stray tfvars go, the digests file stays"
  }

  # Failure handling: nothing continues on failure; every command that changes anything is in the build phase; the only post_build
  # command is the failure summary, run only after a failure.
  assert {
    condition = (!strcontains(aws_codebuild_project.deploy.source[0].buildspec, "CONTINUE") && !strcontains(aws_codebuild_project.deploy.source[0].buildspec, "finally") &&
      keys(yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases) == ["build", "post_build"] &&
      keys(yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build) == ["commands", "on-failure"] &&
      yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.build.on-failure == "ABORT" &&
      keys(yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.post_build) == ["commands"] &&
      length(yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.post_build.commands) == 1 &&
      startswith(yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.post_build.commands[0], "if [ \"$CODEBUILD_BUILD_SUCCEEDING\" = 0 ]") &&
      strcontains(yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.post_build.commands[0], "deploy.sh\" on-failure") &&
      length(regexall("deploy\\.sh", yamldecode(aws_codebuild_project.deploy.source[0].buildspec).phases.post_build.commands[0])) == 1 &&
    yamldecode(aws_codebuild_project.deploy.source[0].buildspec).env.shell == "bash")
    error_message = "a build phase aborting on failure, a post_build holding only the failure summary behind CODEBUILD_BUILD_SUCCEEDING = 0, no finally, no CONTINUE"
  }

  # The verify buildspec keeps its own shape.
  assert {
    condition = (keys(yamldecode(aws_codebuild_project.verify.source[0].buildspec).phases) == ["build"] && keys(yamldecode(aws_codebuild_project.verify.source[0].buildspec).phases.build) == ["commands", "on-failure"] &&
    yamldecode(aws_codebuild_project.verify.source[0].buildspec).phases.build.on-failure == "ABORT" && !strcontains(aws_codebuild_project.verify.source[0].buildspec, "CONTINUE"))
    error_message = "the verify buildspec: only a build phase, on-failure ABORT, no CONTINUE"
  }

  assert {
    condition     = !strcontains(aws_codebuild_project.deploy.source[0].buildspec, "#{") && !strcontains(aws_codebuild_project.deploy.source[0].buildspec, "variables.")
    error_message = "the deploy buildspec reads no pipeline variable"
  }
}

run "terraform_pin_must_be_a_64_hex_checksum_and_a_plain_version" {
  command = plan

  module {
    source = "./modules/prod-pipeline"
  }

  variables {
    terraform_zip_sha256 = "186e0145f5e5f2eb97cbd785bc78f21bae4ef15119349f6ad4fa535b83b10df"
  }

  expect_failures = [var.terraform_zip_sha256]
}

run "terraform_version_must_be_a_plain_version" {
  command = plan

  module {
    source = "./modules/prod-pipeline"
  }

  variables {
    terraform_version = "1.9.8/../../x"
  }

  expect_failures = [var.terraform_version]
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
      zuz-prod-verify = { AWS_REGION = "eu-west-1", GITHUB_REPOSITORY = "bitach-igp/zuzime", REVIEW_STATUS_CREATOR = "zuz-autopilot[bot]", SHARED_ACCOUNT_ID = "222222222222", SHARED_REGION = "us-east-1" }
      zuz-prod-deploy = {
        # T-1310: SHARED_REGION for record.sh; AWS_SHARED_REGION and AWS_WORKLOAD_REGION for configure-profiles.sh --codebuild (no fallback).
        AWS_REGION       = "eu-west-1", AWS_SHARED_REGION = "us-east-1", AWS_WORKLOAD_REGION = "eu-west-1", SHARED_REGION = "us-east-1", GITHUB_REPOSITORY = "bitach-igp/zuzime", PROD_ACCOUNT_ID = "111111111111",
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

# T-1310: the shared region is required (no default in the module; the root passes it) and must be a region name.
run "shared_region_is_required_and_a_region_name" {
  command = plan

  module {
    source = "./modules/prod-pipeline"
  }

  variables {
    shared_region = "us east 1"
  }

  expect_failures = [var.shared_region]
}

run "shared_region_unset_is_refused" {
  command = plan

  module {
    source = "./modules/prod-pipeline"
  }

  variables {
    shared_region = null
  }

  expect_failures = [var.shared_region]
}

# T-1310: the module declares no default for shared_region (a run that leaves it out fails with the missing-variable error).
run "shared_region_has_no_default" {
  command = plan

  module {
    source = "./modules/prod-pipeline"
  }

  assert {
    condition     = aws_codepipeline.this.name != "" && !can(regex("variable \"shared_region\" \\{[^}]*default\\s*=", file("./modules/prod-pipeline/variables.tf"))) && !can(regex("variable \"shared_region\" \\{[^}]*default\\s*=", file("./envs/prod-pipeline/variables.tf")))
    error_message = "shared_region has no default in the module or the root"
  }
}

# T-1303: the module outputs the pipeline's own name and ARN (PROD_PIPELINE_NAME, T-0079, reads the name), and the existing outputs stay.
run "module_outputs_the_pipelines_name_and_arn" {
  command = apply

  module {
    source = "./modules/prod-pipeline"
  }

  assert {
    condition     = output.pipeline_name == aws_codepipeline.this.name && output.pipeline_name == "zuz-prod-release"
    error_message = "pipeline_name must be the pipeline's own name"
  }

  assert {
    condition     = output.pipeline_arn == aws_codepipeline.this.arn
    error_message = "pipeline_arn must be the pipeline's own arn"
  }

  assert {
    condition     = output.starter_role_arn == aws_iam_role.starter.arn && output.deploy_role_arn == aws_iam_role.deploy.arn && output.verify_role_arn == aws_iam_role.verify.arn && output.pipeline_role_arn == aws_iam_role.pipeline.arn
    error_message = "the existing outputs are unchanged"
  }
}

# T-1303: the root passes both through (a whole-root plan of envs/prod-pipeline against the mock provider; the ARN is unknown at plan, so its wiring is read from the source; its S3 backend is not read under a test).
run "root_outputs_the_pipelines_name_and_arn_from_the_module" {
  command = plan

  variables {
    prod_account_id                = "111111111111"
    region                         = "eu-west-1"
    secret_admin_principal_arns    = ["arn:aws:iam::111111111111:role/admin"]
    approver_iam_group_name        = "zuz-prod-approvers"
    shared_account_id              = "222222222222"
    shared_region                  = "us-east-1"
    codeconnections_connection_arn = "arn:aws:codeconnections:eu-west-1:111111111111:connection/00000000-0000-0000-0000-000000000002"
  }

  module {
    source = "./envs/prod-pipeline"
  }

  assert {
    condition     = output.pipeline_name == "zuz-prod-release"
    error_message = "the root's pipeline_name must be the module's"
  }

  assert {
    condition     = output.pipeline_name != "" && alltrue([for n in ["artifact_bucket_name", "kms_key_arn", "terraform_vars_parameter_name", "pager_endpoint_parameter_name", "github_token_secret_name", "approvers", "approver_policy_json"] : can(regex("output \"${n}\"", file("./envs/prod-pipeline/outputs.tf")))])
    error_message = "the root's existing outputs are unchanged"
  }

  assert {
    condition     = output.pipeline_name == module.pipeline.pipeline_name && can(regex("output \"pipeline_arn\" \\{[^}]*value\\s*=\\s*module\\.pipeline\\.pipeline_arn", file("./envs/prod-pipeline/outputs.tf")))
    error_message = "the root's pipeline_name and pipeline_arn come from the module"
  }
}

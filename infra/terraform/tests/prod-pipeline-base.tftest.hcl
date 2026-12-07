# Checks for modules/prod-pipeline-base (T-0081): the prod pipeline's artifact store, key, deploy parameters, GitHub read token and
# approvers, each scoped by its own resource policy. CodePipeline has no resource policy, so everything around it that can carry one
# does. The role ARNs are composed from T-0084's names (the roles need not exist yet), with the account, region and partition from
# data sources. Applied against a mock provider, so nothing is created.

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
      name = "us-east-1"
    }
  }

  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }

  mock_resource "aws_kms_key" {
    defaults = {
      arn = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001"
    }
  }

  mock_resource "aws_s3_bucket" {
    defaults = {
      arn = "arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111"
    }
  }

  mock_resource "aws_secretsmanager_secret" {
    defaults = {
      arn = "arn:aws:secretsmanager:us-east-1:111111111111:secret:zuz/prod/pipeline/github-read-token-AbCdEf"
    }
  }

  mock_resource "aws_iam_policy" {
    defaults = {
      arn = "arn:aws:iam::111111111111:policy/zuz-prod-pipeline-approve"
    }
  }
}

# The mock provider renders no policy JSON, so the policy asserts below read each document's statement blocks. Each document gets a
# distinct json here only so the wiring asserts (which document a resource carries) cannot pass on the wrong one.
override_data {
  target = data.aws_iam_policy_document.key
  values = { json = "{\"Id\":\"key\"}" }
}

override_data {
  target = data.aws_iam_policy_document.bucket
  values = { json = "{\"Id\":\"bucket\"}" }
}

override_data {
  target = data.aws_iam_policy_document.github_token
  values = { json = "{\"Id\":\"github_token\"}" }
}

override_data {
  target = data.aws_iam_policy_document.approver
  values = { json = "{\"Id\":\"approver\"}" }
}

variables {
  secret_admin_principal_arns = ["arn:aws:iam::111111111111:role/owner-admin"]
  approver_iam_group_name     = "zuz-prod-approvers"
}

run "artifact_store_is_versioned_private_and_encrypted_with_its_own_rotating_key" {
  command = apply

  module {
    source = "./modules/prod-pipeline-base"
  }

  assert {
    condition     = aws_s3_bucket.artifacts.bucket == "zuz-prod-pipeline-artifacts-111111111111"
    error_message = "the bucket name is composed from the account id (a data source), never a literal"
  }

  assert {
    condition     = one(aws_s3_bucket_versioning.artifacts.versioning_configuration).status == "Enabled"
    error_message = "the artifact bucket is versioned"
  }

  assert {
    condition = (
      aws_s3_bucket_public_access_block.artifacts.block_public_acls &&
      aws_s3_bucket_public_access_block.artifacts.block_public_policy &&
      aws_s3_bucket_public_access_block.artifacts.ignore_public_acls &&
      aws_s3_bucket_public_access_block.artifacts.restrict_public_buckets
    )
    error_message = "all four public access blocks are on"
  }

  assert {
    condition = alltrue([for r in aws_s3_bucket_server_side_encryption_configuration.artifacts.rule : (
      one(r.apply_server_side_encryption_by_default).sse_algorithm == "aws:kms" &&
      one(r.apply_server_side_encryption_by_default).kms_master_key_id == aws_kms_key.artifacts.arn
    )])
    error_message = "SSE-KMS with the key this module creates"
  }

  assert {
    condition     = aws_kms_key.artifacts.enable_key_rotation
    error_message = "the customer key rotates"
  }

  assert {
    condition     = aws_s3_bucket_policy.artifacts.bucket == aws_s3_bucket.artifacts.id && aws_s3_bucket_policy.artifacts.policy == "{\"Id\":\"bucket\"}"
    error_message = "the bucket document is the policy on the artifact bucket"
  }
}

run "bucket_policy_denies_non_tls_and_writes_by_any_principal_but_the_pipeline_roles" {
  command = apply

  module {
    source = "./modules/prod-pipeline-base"
  }

  assert {
    condition = length([for s in data.aws_iam_policy_document.bucket.statement : s if(
      s.sid == "DenyInsecureTransport" && s.effect == "Deny" && toset(s.actions) == toset(["s3:*"]) &&
      jsonencode(one(s.principals)) == jsonencode({ type = "*", identifiers = ["*"] }) &&
      jsonencode(one(s.condition)) == jsonencode({ test = "Bool", variable = "aws:SecureTransport", values = ["false"] }) &&
      toset(s.resources) == toset(["arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111", "arn:aws:s3:::zuz-prod-pipeline-artifacts-111111111111/*"])
    )]) == 1
    error_message = "a non-TLS request is denied on the bucket and its objects"
  }

  assert {
    condition = length([for s in data.aws_iam_policy_document.bucket.statement : s if(
      s.sid == "DenyWritesExceptPipelineRoles" && s.effect == "Deny" &&
      toset(s.actions) == toset([
        "s3:PutObject", "s3:DeleteObject*", "s3:PutBucketPolicy", "s3:DeleteBucketPolicy", "s3:PutBucketVersioning", "s3:PutLifecycleConfiguration",
      ]) &&
      jsonencode(one(s.principals)) == jsonencode({ type = "*", identifiers = ["*"] }) &&
      one(s.condition).test == "ArnNotEquals" && one(s.condition).variable == "aws:PrincipalArn" &&
      toset(one(s.condition).values) == toset([
        "arn:aws:iam::111111111111:role/zuz-prod-pipeline",
        "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify",
        "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy",
      ])
    )]) == 1
    error_message = "object writes and deletes, the bucket policy, versioning and lifecycle are denied to every principal whose aws:PrincipalArn is not one of the three pipeline roles"
  }

  assert {
    condition = alltrue([for s in data.aws_iam_policy_document.bucket.statement : (
      s.effect == "Deny" && alltrue([for p in s.principals : p.type == "*" && toset(p.identifiers) == toset(["*"])])
    )])
    error_message = "only Deny statements, and no named Principal: the roles are matched by condition so they need not exist yet"
  }
}

run "key_keeps_root_administration_and_lets_only_the_pipeline_roles_use_it" {
  command = apply

  module {
    source = "./modules/prod-pipeline-base"
  }

  assert {
    condition = length([for s in data.aws_iam_policy_document.key.statement : s if(
      s.sid == "AccountRootAdministration" &&
      jsonencode(one(s.principals)) == jsonencode({ type = "AWS", identifiers = ["arn:aws:iam::111111111111:root"] }) &&
      contains(s.actions, "kms:PutKeyPolicy") && contains(s.actions, "kms:ScheduleKeyDeletion") && contains(s.actions, "kms:CancelKeyDeletion")
    )]) == 1
    error_message = "the account root administers the key (a key with no administrator is unrecoverable)"
  }

  assert {
    condition = alltrue(flatten([for s in data.aws_iam_policy_document.key.statement : [
      for a in s.actions : !strcontains(a, "*") && !contains([
        "kms:CreateGrant", "kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey", "kms:GenerateDataKeyPair", "kms:GenerateDataKeyPairWithoutPlaintext",
        "kms:GenerateDataKeyWithoutPlaintext", "kms:ReEncryptFrom", "kms:ReEncryptTo", "kms:Sign", "kms:GenerateMac",
      ], a)
    ] if s.sid == "AccountRootAdministration"]))
    error_message = "the root statement lists its actions one by one: no wildcard, no kms:CreateGrant, nothing cryptographic"
  }

  assert {
    condition = alltrue(flatten([for s in data.aws_iam_policy_document.key.statement : [
      for a in s.actions : !strcontains(a, "*") && !contains(["kms:CreateGrant", "kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey"], a)
    ] if s.sid != "PipelineRolesUse"]))
    error_message = "no statement but the pipeline roles' grants decryption, data keys or grants"
  }

  assert {
    condition     = length(data.aws_iam_policy_document.key.statement) == 2
    error_message = "root administration and the pipeline roles' use, nothing else"
  }

  assert {
    # HCL does not short-circuit &&, so the condition is read only from the statement that has one.
    condition = length([for s in data.aws_iam_policy_document.key.statement : s if s.sid != "PipelineRolesUse" ? false : (
      (s.effect == "Allow" || s.effect == null) &&
      toset(s.actions) == toset(["kms:Decrypt", "kms:GenerateDataKey"]) &&
      one(s.condition).test == "ArnEquals" && one(s.condition).variable == "aws:PrincipalArn" &&
      toset(one(s.condition).values) == toset([
        "arn:aws:iam::111111111111:role/zuz-prod-pipeline",
        "arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify",
        "arn:aws:iam::111111111111:role/zuz-prod-pipeline-deploy",
      ])
    )]) == 1
    error_message = "Decrypt and GenerateDataKey only where aws:PrincipalArn is one of the three pipeline roles"
  }

  assert {
    condition     = aws_kms_key.artifacts.policy == "{\"Id\":\"key\"}"
    error_message = "the key carries this policy"
  }
}

run "role_names_follow_the_variables" {
  command = apply

  module {
    source = "./modules/prod-pipeline-base"
  }

  variables {
    pipeline_role_name = "p-role"
    verify_role_name   = "v-role"
    deploy_role_name   = "d-role"
  }

  assert {
    condition = toset(one([for s in data.aws_iam_policy_document.bucket.statement : one(s.condition).values if s.sid == "DenyWritesExceptPipelineRoles"])) == toset([
      "arn:aws:iam::111111111111:role/p-role", "arn:aws:iam::111111111111:role/v-role", "arn:aws:iam::111111111111:role/d-role",
    ])
    error_message = "the composed ARNs follow the role name variables"
  }
}

run "parameters_hold_a_placeholder_and_the_real_values_stay_out_of_state" {
  command = apply

  module {
    source = "./modules/prod-pipeline-base"
  }

  # ignore_changes = [value] cannot be read by an assert; it is in main.tf beside each parameter.
  assert {
    condition     = aws_ssm_parameter.terraform_vars.name == "/zuz/prod/pipeline/terraform-vars" && aws_ssm_parameter.terraform_vars.type == "String"
    error_message = "terraform-vars is a String at its default name"
  }

  assert {
    condition     = aws_ssm_parameter.pager_endpoint.name == "/zuz/prod/pipeline/pager-endpoint" && aws_ssm_parameter.pager_endpoint.type == "SecureString"
    error_message = "pager-endpoint is a SecureString at its default name"
  }

  assert {
    condition     = nonsensitive(aws_ssm_parameter.terraform_vars.value) == "placeholder" && nonsensitive(aws_ssm_parameter.pager_endpoint.value) == "placeholder"
    error_message = "both are created with a placeholder; the owner puts the real values"
  }
}

run "parameter_names_are_variables" {
  command = apply

  module {
    source = "./modules/prod-pipeline-base"
  }

  variables {
    terraform_vars_parameter = "/x/tfvars"
    pager_endpoint_parameter = "/x/pager"
  }

  assert {
    condition     = aws_ssm_parameter.terraform_vars.name == "/x/tfvars" && aws_ssm_parameter.pager_endpoint.name == "/x/pager"
    error_message = "the parameter names follow the variables"
  }
}

run "token_secret_is_readable_only_by_the_verify_role_and_writable_only_by_the_admins" {
  command = apply

  module {
    source = "./modules/prod-pipeline-base"
  }

  assert {
    condition     = aws_secretsmanager_secret_policy.github_token.secret_arn == aws_secretsmanager_secret.github_token.arn && aws_secretsmanager_secret_policy.github_token.block_public_policy && aws_secretsmanager_secret_policy.github_token.policy == "{\"Id\":\"github_token\"}"
    error_message = "the resource policy is on the token secret and blocks a public policy"
  }

  assert {
    condition = length([for s in data.aws_iam_policy_document.github_token.statement : s if(
      s.sid == "DenyReadExceptVerifyRole" && s.effect == "Deny" && toset(s.actions) == toset(["secretsmanager:GetSecretValue"]) &&
      jsonencode(one(s.principals)) == jsonencode({ type = "*", identifiers = ["*"] }) &&
      jsonencode(one(s.condition)) == jsonencode({ test = "ArnNotEquals", variable = "aws:PrincipalArn", values = ["arn:aws:iam::111111111111:role/zuz-prod-pipeline-verify"] })
    )]) == 1
    error_message = "GetSecretValue is denied to every principal but the verify build role"
  }

  assert {
    condition = length([for s in data.aws_iam_policy_document.github_token.statement : s if(
      s.sid == "DenyWriteExceptAdmins" && s.effect == "Deny" && toset(s.actions) == toset(["secretsmanager:PutSecretValue", "secretsmanager:UpdateSecret"]) &&
      jsonencode(one(s.principals)) == jsonencode({ type = "*", identifiers = ["*"] }) &&
      one(s.condition).variable == "aws:PrincipalArn" && one(s.condition).test == "ArnNotLike" &&
      toset(one(s.condition).values) == toset(["arn:aws:iam::111111111111:role/owner-admin"])
    )]) == 1
    error_message = "PutSecretValue and UpdateSecret (which can set a value too) are denied to every principal but var.secret_admin_principal_arns"
  }

  assert {
    condition     = length(data.aws_iam_policy_document.github_token.statement) == 2
    error_message = "the two denies and nothing else"
  }
}

run "an_empty_secret_admin_list_is_refused" {
  command = plan

  module {
    source = "./modules/prod-pipeline-base"
  }

  variables {
    secret_admin_principal_arns = []
  }

  expect_failures = [var.secret_admin_principal_arns]
}

run "approver_policy_approves_exactly_the_approve_action_and_reads_the_pipeline_builds_and_logs" {
  command = apply

  module {
    source = "./modules/prod-pipeline-base"
  }

  assert {
    condition = length([for s in data.aws_iam_policy_document.approver.statement : s if(
      s.sid == "Approve" && toset(s.actions) == toset(["codepipeline:PutApprovalResult"]) &&
      jsonencode(s.resources) == jsonencode(["arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release/Approve/Approve"])
    )]) == 1
    error_message = "PutApprovalResult on exactly <pipeline>/Approve/Approve"
  }

  assert {
    condition = alltrue(flatten([for s in data.aws_iam_policy_document.approver.statement : [
      for a in s.actions : a != "codepipeline:PutApprovalResult" if s.sid != "Approve"
    ]]))
    error_message = "no other statement grants PutApprovalResult"
  }

  assert {
    condition = length([for s in data.aws_iam_policy_document.approver.statement : s if(
      s.sid == "ReadPipeline" &&
      toset(s.actions) == toset(["codepipeline:GetPipeline", "codepipeline:GetPipelineState", "codepipeline:GetPipelineExecution", "codepipeline:ListPipelineExecutions"]) &&
      jsonencode(s.resources) == jsonencode(["arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release"])
    )]) == 1
    error_message = "the pipeline read actions on the pipeline"
  }

  assert {
    condition = length([for s in data.aws_iam_policy_document.approver.statement : s if(
      s.sid == "ReadBuilds" && toset(s.actions) == toset(["codebuild:BatchGetBuilds"]) &&
      toset(s.resources) == toset(["arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-verify", "arn:aws:codebuild:us-east-1:111111111111:project/zuz-prod-deploy"])
    )]) == 1
    error_message = "BatchGetBuilds on the two projects"
  }

  assert {
    condition = length([for s in data.aws_iam_policy_document.approver.statement : s if(
      s.sid == "ReadBuildLogs" && alltrue([for a in s.actions : startswith(a, "logs:Get") || startswith(a, "logs:Filter") || startswith(a, "logs:Describe")]) &&
      toset(s.resources) == toset([
        "arn:aws:logs:us-east-1:111111111111:log-group:/aws/codebuild/zuz-prod-verify:*",
        "arn:aws:logs:us-east-1:111111111111:log-group:/aws/codebuild/zuz-prod-deploy:*",
      ])
    )]) == 1
    error_message = "log reads on the two projects' log groups only"
  }

  assert {
    condition     = length(data.aws_iam_policy_document.approver.statement) == 4 && alltrue([for s in data.aws_iam_policy_document.approver.statement : s.effect == "Allow" || s.effect == null])
    error_message = "the four statements and nothing else"
  }

  assert {
    condition     = length(aws_iam_group_policy_attachment.approver) == 1 && aws_iam_group_policy_attachment.approver[0].group == "zuz-prod-approvers"
    error_message = "with a group, the approver policy is attached to it"
  }

  assert {
    condition     = aws_iam_group_policy_attachment.approver[0].policy_arn == aws_iam_policy.approver[0].arn && aws_iam_policy.approver[0].name == "zuz-prod-pipeline-approve" && aws_iam_policy.approver[0].policy == "{\"Id\":\"approver\"}"
    error_message = "the attached policy is the approver policy"
  }

  assert {
    condition     = jsonencode(output.approvers) == jsonencode({ iam_group_name = "zuz-prod-approvers", permission_set_name = null })
    error_message = "the approver names are an output"
  }

  assert {
    condition     = output.approve_action_arn == "arn:aws:codepipeline:us-east-1:111111111111:zuz-prod-release/Approve/Approve"
    error_message = "the approve action ARN is an output"
  }
}

run "a_permission_set_gets_the_policy_as_an_output_only" {
  command = apply

  module {
    source = "./modules/prod-pipeline-base"
  }

  variables {
    approver_iam_group_name      = null
    approver_permission_set_name = "ZuzProdApprover"
  }

  assert {
    condition     = length(aws_iam_group_policy_attachment.approver) == 0 && length(aws_iam_policy.approver) == 0
    error_message = "nothing is attached or created in IAM for a permission set"
  }

  assert {
    condition     = output.approver_policy_json == "{\"Id\":\"approver\"}" && output.approver_policy_arn == null
    error_message = "the policy document is output for the owner to paste into the permission set"
  }

  assert {
    condition     = jsonencode(output.approvers) == jsonencode({ iam_group_name = null, permission_set_name = "ZuzProdApprover" })
    error_message = "the approver names are an output"
  }
}

run "both_a_group_and_a_permission_set_is_refused" {
  command = plan

  module {
    source = "./modules/prod-pipeline-base"
  }

  variables {
    approver_permission_set_name = "ZuzProdApprover"
  }

  expect_failures = [data.aws_iam_policy_document.approver]
}

run "neither_a_group_nor_a_permission_set_is_refused" {
  command = plan

  module {
    source = "./modules/prod-pipeline-base"
  }

  variables {
    approver_iam_group_name = null
  }

  expect_failures = [data.aws_iam_policy_document.approver]
}

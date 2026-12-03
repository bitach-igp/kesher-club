# Checks for modules/oidc (T-0070): prod is reachable only from a job on the prod GitHub environment. The prod role's trust
# policy allows the subject repo:<repository>:environment:prod and no other; the non-prod role (main, pull requests, staging) has
# no prod subject, no prod deploy role and no prod state object. Applied against a mock provider, so nothing is created.

mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = {
      partition = "aws"
    }
  }

  mock_resource "aws_iam_openid_connect_provider" {
    defaults = {
      arn = "arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com"
    }
  }

  mock_resource "aws_iam_role" {
    defaults = {
      arn = "arn:aws:iam::111111111111:role/mock"
    }
  }

  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
}

variables {
  github_repository    = "acme/club"
  ecr_repository_arns  = ["arn:aws:ecr:us-east-1:111111111111:repository/kesher/api"]
  assumable_role_arns  = ["arn:aws:iam::222222222222:role/kesher-deploy"]
  prod_deploy_role_arn = "arn:aws:iam::333333333333:role/kesher-deploy"
  staging_domain       = "staging.example.com"
  hosted_zone_arns     = ["arn:aws:route53:::hostedzone/Z000000000000"]
  state_bucket_arn     = "arn:aws:s3:::tfstate"
  state_lock_table_arn = "arn:aws:dynamodb:us-east-1:111111111111:table/tfstate-lock"
  state_kms_key_arn    = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001"
}

run "prod_role_trusts_only_the_prod_environment_subject" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = toset(one([
      for c in one(data.aws_iam_policy_document.trust_prod.statement).condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"
    ])) == toset(["repo:acme/club:environment:prod"])
    error_message = "the prod role's subject is exactly repo:<repository>:environment:prod"
  }

  assert {
    condition = alltrue([
      for c in one(data.aws_iam_policy_document.trust_prod.statement).condition : c.test == "StringEquals"
    ])
    error_message = "exact matches only: no StringLike wildcard on the prod role"
  }

  assert {
    condition = toset(one([
      for c in one(data.aws_iam_policy_document.trust_prod.statement).condition : c.values if c.variable == "token.actions.githubusercontent.com:aud"
    ])) == toset(["sts.amazonaws.com"])
    error_message = "the audience is STS"
  }

  assert {
    condition     = toset(one(data.aws_iam_policy_document.trust_prod.statement).actions) == toset(["sts:AssumeRoleWithWebIdentity"]) && length(data.aws_iam_policy_document.trust_prod.statement) == 1
    error_message = "one statement: web-identity assumption only"
  }
}

run "a_pull_request_or_main_subject_cannot_assume_prod" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = alltrue([
      for s in ["pull_request", "ref:refs/heads/main", "environment:staging"] : !contains(tolist(one([
        for c in one(data.aws_iam_policy_document.trust_prod.statement).condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"
      ])), "repo:acme/club:${s}")
    ])
    error_message = "none of the PR, main or staging subjects is in the prod role's trust"
  }

  assert {
    condition = toset(one([
      for c in one(data.aws_iam_policy_document.trust.statement).condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"
    ])) == toset(["repo:acme/club:ref:refs/heads/main", "repo:acme/club:pull_request", "repo:acme/club:environment:staging"])
    error_message = "the non-prod role trusts main, pull requests and staging, and nothing else"
  }

  assert {
    condition = alltrue([
      for c in one(data.aws_iam_policy_document.trust.statement).condition : c.test == "StringEquals"
    ])
    error_message = "exact matches only on the non-prod role too"
  }

  assert {
    condition     = aws_iam_role.ci.name != aws_iam_role.ci_prod.name && aws_iam_role.ci_prod.name == "kesher-github-ci-prod"
    error_message = "prod has its own role"
  }
}

run "the_non_prod_role_has_no_path_to_prod" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.ci.statement : s.resources if s.sid == "AssumeDeployRoles"
    ])) == toset(["arn:aws:iam::222222222222:role/kesher-deploy"])
    error_message = "the non-prod role may assume staging's deploy role only"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.ci.statement : s.resources if s.sid == "TerraformStateObjects"
    ])) == toset(["arn:aws:s3:::tfstate/envs/staging.tfstate", "arn:aws:s3:::tfstate/preview/*"])
    error_message = "the non-prod role reaches staging's and the previews' state, not prod's"
  }

  assert {
    condition     = length([for s in data.aws_iam_policy_document.ci.statement : s if s.sid == "EcrPush"]) == 1
    error_message = "preview and release keep the ECR push on the non-prod role"
  }
}

run "the_prod_role_assumes_prod_and_reads_only_prod_state" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.ci_prod.statement : s.resources if s.sid == "AssumeDeployRoles"
    ])) == toset(["arn:aws:iam::333333333333:role/kesher-deploy", "arn:aws:iam::222222222222:role/kesher-deploy"])
    error_message = "the prod role assumes prod's deploy role and staging's (the prod gate reads staging's record)"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.ci_prod.statement : s.resources if s.sid == "TerraformStateObjects"
    ])) == toset(["arn:aws:s3:::tfstate/envs/prod.tfstate"])
    error_message = "the prod role reaches prod's state object only"
  }

  assert {
    condition     = length([for s in data.aws_iam_policy_document.ci_prod.statement : s if s.sid == "EcrPush" || s.sid == "EcrLogin"]) == 0
    error_message = "the prod role pushes no images"
  }
}

run "the_non_prod_role_cannot_be_given_a_prod_subject" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    allowed_subjects = ["ref:refs/heads/main", "environment:prod"]
  }

  expect_failures = [var.allowed_subjects]
}

run "the_non_prod_role_cannot_be_given_a_wildcard_subject" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    allowed_subjects = ["environment:*"]
  }

  expect_failures = [var.allowed_subjects]
}

run "the_non_prod_role_cannot_be_given_prod_state" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    state_object_keys = ["envs/staging.tfstate", "envs/prod.tfstate"]
  }

  expect_failures = [var.state_object_keys]
}

run "the_two_roles_must_differ" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    prod_role_name = "kesher-github-ci"
  }

  expect_failures = [aws_iam_role.ci_prod]
}

run "the_non_prod_role_cannot_list_prod_s_deploy_role" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    assumable_role_arns = ["arn:aws:iam::222222222222:role/kesher-deploy", "arn:aws:iam::333333333333:role/kesher-deploy"]
  }

  expect_failures = [var.assumable_role_arns]
}

run "the_staging_domain_cannot_be_the_zone_apex_a_wildcard_or_prod" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    staging_domain = "example.com"
  }

  expect_failures = [var.staging_domain]
}

run "the_staging_domain_cannot_name_prod" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    staging_domain = "prod.example.com"
  }

  expect_failures = [var.staging_domain]
}

run "the_non_prod_role_changes_only_staging_dns_and_state_locks" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.ci.statement : one([for c in s.condition : c.values if c.variable == "route53:ChangeResourceRecordSetsNormalizedRecordNames"]) if s.sid == "Route53Records"
    ])) == toset(["staging.example.com", "*.staging.example.com"])
    error_message = "the non-prod role may change records only at the staging domain and under it, never prod's names or the apex"
  }

  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.ci.statement : one(s.condition).test == "ForAllValues:StringLike" if s.sid == "Route53Records"
    ])
    error_message = "the record-name condition is ForAllValues, so every name in a change batch must match"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.ci.statement : one([for c in s.condition : c.values if c.variable == "dynamodb:LeadingKeys"]) if s.sid == "TerraformStateLock"
    ])) == toset(["tfstate/envs/staging.tfstate*", "tfstate/preview/**"])
    error_message = "the non-prod role locks only staging's and the previews' states (the -md5 digest item included)"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.ci.statement : one([for c in s.condition : c.values if c.variable == "s3:prefix"]) if s.sid == "TerraformStateBucket"
    ])) == toset(["envs/staging.tfstate*", "preview/**", "env:/*"])
    error_message = "the non-prod role lists only its own state prefixes"
  }
}

run "the_prod_role_locks_only_prod_state" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.ci_prod.statement : one([for c in s.condition : c.values if c.variable == "dynamodb:LeadingKeys"]) if s.sid == "TerraformStateLock"
    ])) == toset(["tfstate/envs/prod.tfstate*"])
    error_message = "the prod role locks prod's state only"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.ci_prod.statement : one([for c in s.condition : c.values if c.variable == "s3:prefix"]) if s.sid == "TerraformStateBucket"
    ])) == toset(["envs/prod.tfstate*", "env:/*"])
    error_message = "the prod role lists only prod's state prefix"
  }
}

# The mocked policy documents above all return one static JSON string, which would hide a role wired to the wrong document. Here each
# document gets its own JSON, so swapping the prod and non-prod trust (or permission) documents fails.
run "each_role_carries_its_own_documents" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  override_data {
    target = data.aws_iam_policy_document.trust
    values = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[],\"Id\":\"trust-nonprod\"}"
    }
  }

  override_data {
    target = data.aws_iam_policy_document.trust_prod
    values = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[],\"Id\":\"trust-prod\"}"
    }
  }

  override_data {
    target = data.aws_iam_policy_document.ci
    values = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[],\"Id\":\"policy-nonprod\"}"
    }
  }

  override_data {
    target = data.aws_iam_policy_document.ci_prod
    values = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[],\"Id\":\"policy-prod\"}"
    }
  }

  assert {
    condition     = aws_iam_role.ci_prod.assume_role_policy == data.aws_iam_policy_document.trust_prod.json && aws_iam_role.ci.assume_role_policy == data.aws_iam_policy_document.trust.json
    error_message = "each role carries its own trust policy"
  }

  assert {
    condition     = aws_iam_role.ci_prod.assume_role_policy != aws_iam_role.ci.assume_role_policy
    error_message = "the two trust policies are different documents"
  }

  assert {
    condition     = aws_iam_role_policy.ci_prod.policy == data.aws_iam_policy_document.ci_prod.json && aws_iam_role_policy.ci.policy == data.aws_iam_policy_document.ci.json
    error_message = "each role carries its own permissions"
  }

  assert {
    condition     = aws_iam_role_policy.ci_prod.policy != aws_iam_role_policy.ci.policy
    error_message = "the two permission documents are different"
  }
}

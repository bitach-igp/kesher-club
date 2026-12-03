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
  github_repository        = "acme/club"
  ecr_repository_arns      = ["arn:aws:ecr:us-east-1:111111111111:repository/kesher/api"]
  assumable_role_arns      = ["arn:aws:iam::222222222222:role/kesher-deploy"]
  prod_assumable_role_arns = ["arn:aws:iam::333333333333:role/kesher-deploy", "arn:aws:iam::222222222222:role/kesher-deploy"]
  hosted_zone_arns         = ["arn:aws:route53:::hostedzone/Z000000000000"]
  state_bucket_arn         = "arn:aws:s3:::tfstate"
  state_lock_table_arn     = "arn:aws:dynamodb:us-east-1:111111111111:table/tfstate-lock"
  state_kms_key_arn        = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001"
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

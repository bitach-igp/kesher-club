# Checks for modules/oidc (T-0070): the non-prod role (main, pull requests, staging) has no prod subject, no prod deploy role and no
# prod state object. Applied against a mock provider, so nothing is created.
# T-0094: the read-only plan role trusts exactly `pull_request`, reads only staging's state (no write, no lock write), may assume only
# staging's zuz-plan and names nothing of prod; staging's zuz-plan denies every data-reading action (the envs/staging runs at the end).
# T-0074: the repository's subject template is customised (repo, context, ref, job_workflow_ref), so every non-prod and plan subject
# names its workflow file and ref; pull-request subjects are StringLike patterns whose only wildcard is the PR number. The subject
# strings below for push, pull_request and workflow_dispatch jobs are INFERRED from GitHub's one documented (environment) example, not
# documented by GitHub; docs/setup/release.md has the owner compare them with real tokens before any apply. These tests prove the
# module's logic over those strings, not that GitHub issues them. The prod role trusts NO GitHub OIDC subject in any shape (an Allow
# for the account root alone, overridden by a Deny of every principal), so neither a template reset nor an apply before the template is set opens prod; no non-prod or plan subject matches a prod
# subject in either shape (IAM's StringLike evaluated here as an anchored regex: `*` matches any run, `:` included).
# T-0076: deploy.yml on environment:staging from main runs as its own role, zuz-github-staging-deploy, the only role that may assume
# staging's zuz-deploy-record and write staging's state; the non-prod role loses that subject and staging's state. The trust is one
# exact subject pinned to refs/heads/main and deploy.yml@refs/heads/main (the GitHub environments have no protection rules).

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

  # For the whole-root plan of envs/staging at the end (ARNs are validated at plan time).
  mock_resource "aws_acm_certificate" {
    defaults = { arn = "arn:aws:acm:il-central-1:444444444444:certificate/00000000-0000-0000-0000-000000000000" }
  }
  mock_resource "aws_acm_certificate_validation" {
    defaults = { certificate_arn = "arn:aws:acm:il-central-1:444444444444:certificate/00000000-0000-0000-0000-000000000000" }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "444444444444" }
  }
}

# envs/staging declares these aliases; the zuz-plan runs below exercise that root, so they are mocked too (unused by the module runs).
mock_provider "aws" {
  alias = "dr"
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "444444444444" }
  }
}

mock_provider "aws" {
  alias = "ses"
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "444444444444" }
  }
}

mock_provider "aws" {
  alias = "dns"
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "444444444444" }
  }
}

variables {
  github_repository    = "acme/club"
  ecr_repository_arns  = ["arn:aws:ecr:us-east-1:111111111111:repository/zuz/api"]
  assumable_role_arns  = ["arn:aws:iam::222222222222:role/zuz-deploy"]
  prod_deploy_role_arn = "arn:aws:iam::333333333333:role/zuz-deploy"
  staging_domain       = "staging.example.com"
  hosted_zone_arns     = ["arn:aws:route53:::hostedzone/Z000000000000"]
  state_bucket_arn     = "arn:aws:s3:::tfstate"
  state_lock_table_arn = "arn:aws:dynamodb:us-east-1:111111111111:table/tfstate-lock"
  state_kms_key_arn    = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001"

  plan_assumable_role_arn = "arn:aws:iam::222222222222:role/zuz-plan"

  staging_record_role_arn            = "arn:aws:iam::222222222222:role/zuz-deploy-record"
  staging_deploy_assumable_role_arns = ["arn:aws:iam::222222222222:role/zuz-deploy", "arn:aws:iam::222222222222:role/zuz-deploy-record"]

  # The runs below check the strict shape (after T-0090's cut-over); "before_the_cutover_*" checks the module's default, false.
  staging_deploy_cutover = true
}

# ---- the prod role trusts no GitHub subject (T-0074) -----------------------------------------------------------------
# A small evaluator of the prod trust document: a web-identity token with subject `s` from the GitHub provider can assume the role
# when some Allow statement names that provider (or any principal), allows AssumeRoleWithWebIdentity (or sts:* / *) and whose subject
# conditions all accept `s` (StringEquals exact, StringLike as an anchored regex; a statement without a subject condition accepts every
# subject). The evaluator ignores the Deny on purpose, so it is stricter than IAM: no Allow may admit a GitHub token at all, even one
# the Deny would override. Any probe accepted fails the run, the default-shape environment:prod first among them.

run "no_github_oidc_subject_can_assume_the_prod_role" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = alltrue([
      for s in [
        # GitHub's default shape (template unset or reset with use_default=true), the subject the prod role trusted before T-0074.
        "repo:acme/club:environment:prod",
        "repo:acme/club:ref:refs/heads/main",
        "repo:acme/club:pull_request",
        "repo:acme/club:environment:staging",
        # The customised (inferred) shape: prod-environment jobs from main, another branch and a pull request, and every non-prod one.
        "repo:acme/club:environment:prod:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
        "repo:acme/club:environment:prod:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy-web.yml@refs/heads/main",
        "repo:acme/club:environment:prod:ref:refs/heads/evil:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/evil",
        "repo:acme/club:environment:prod:ref:refs/pull/7/merge:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/pull/7/merge",
        "repo:acme/club:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/heads/main",
        "repo:acme/club:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
        "repo:acme/club:pull_request:ref:refs/pull/7/merge:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/pull/7/merge",
        ] : !anytrue([
          for st in data.aws_iam_policy_document.trust_prod.statement : (
            (st.effect == null || st.effect == "Allow") &&
            length(setintersection(toset(st.actions), toset(["sts:AssumeRoleWithWebIdentity", "sts:*", "*"]))) > 0 &&
            anytrue([
              for p in try(tolist(st.principals), []) : p.type == "*" || contains(p.identifiers, "*") || (p.type == "Federated" && (contains(p.identifiers, "*") || contains(p.identifiers, "arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com")))
            ]) &&
            alltrue([
              for c in try(tolist(st.condition), []) : c.test == "StringEquals" ? contains(c.values, s) : (
                c.test == "StringLike" ? anytrue([for v in c.values : can(regex("^${replace(replace(replace(v, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", s))]) : true
              ) if c.variable == "token.actions.githubusercontent.com:sub"
            ])
          )
      ])
    ])
    error_message = "a GitHub OIDC subject (the default-shape environment:prod included) can assume the prod role"
  }

  # Stated directly as well. Exactly one Allow: sts:AssumeRole for the account root alone (the mocked caller identity's account), no
  # condition, no Federated principal, no GitHub provider. It is there so IAM accepts the document; the Deny below overrides it.
  assert {
    condition = length([
      for st in data.aws_iam_policy_document.trust_prod.statement : st if st.effect == null || st.effect == "Allow"
      ]) == 1 && alltrue([
      for st in data.aws_iam_policy_document.trust_prod.statement :
      toset(st.actions) == toset(["sts:AssumeRole"]) && try(length(st.condition), 0) == 0 && length(try(tolist(st.principals), [])) == 1 &&
      alltrue([for p in try(tolist(st.principals), []) : p.type == "AWS" && toset(p.identifiers) == toset(["arn:aws:iam::444444444444:root"])])
      if st.effect == null || st.effect == "Allow"
    ])
    error_message = "the prod trust's only Allow is sts:AssumeRole for the account root, with no condition, no Federated principal and no GitHub provider"
  }

  # And the Deny of every principal for every way into a role, web identity included, with no condition: it overrides the root's Allow.
  assert {
    condition = length([
      for st in data.aws_iam_policy_document.trust_prod.statement : st
      if st.effect == "Deny" && try(length(st.condition), 0) == 0 &&
      length(setsubtract(toset(["sts:AssumeRole", "sts:AssumeRoleWithSAML", "sts:AssumeRoleWithWebIdentity", "sts:SetSourceIdentity", "sts:TagSession"]), toset(st.actions))) == 0 &&
      alltrue([for p in try(tolist(st.principals), []) : p.type == "*" && toset(p.identifiers) == toset(["*"])]) && length(try(tolist(st.principals), [])) == 1
    ]) == 1 && length(data.aws_iam_policy_document.trust_prod.statement) == 2
    error_message = "the prod trust has a Deny of every principal for sts:AssumeRole*, SetSourceIdentity and TagSession, and nothing besides it and the root's Allow"
  }

  assert {
    condition     = aws_iam_role.ci.name != aws_iam_role.ci_prod.name && aws_iam_role.ci_prod.name == "zuz-github-ci-prod"
    error_message = "prod has its own role"
  }
}

# ---- subject shape (T-0074) ------------------------------------------------------------------------------------------

run "the_non_prod_role_trusts_named_workflows_on_main_staging_and_pull_requests" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = toset(flatten([
      for st in data.aws_iam_policy_document.trust.statement : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub" && c.test == "StringEquals"]
      ])) == toset([
      "repo:acme/club:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/heads/main",
      "repo:acme/club:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
      "repo:acme/club:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy-web.yml@refs/heads/main",
    ])
    error_message = "the exact subjects are release.yml and deploy.yml (verify) on main and deploy-web.yml on staging from main, and nothing else (deploy.yml on staging has its own role, T-0076)"
  }

  assert {
    condition = toset(flatten([
      for st in data.aws_iam_policy_document.trust.statement : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub" && c.test == "StringLike"]
      ])) == toset([
      "repo:acme/club:pull_request:ref:refs/pull/*/merge:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/pull/*/merge",
    ])
    error_message = "the only pattern is preview.yml on a pull request, the PR number its only wildcard"
  }

  # Conditions in one statement are ANDed: the exact subjects and the pattern live in separate statements, each with its own audience.
  assert {
    condition = length(data.aws_iam_policy_document.trust.statement) == 2 && alltrue([
      for st in data.aws_iam_policy_document.trust.statement :
      toset(st.actions) == toset(["sts:AssumeRoleWithWebIdentity"]) &&
      length([for c in st.condition : c if c.variable == "token.actions.githubusercontent.com:sub"]) == 1 &&
      toset(one([for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:aud" && c.test == "StringEquals"])) == toset(["sts.amazonaws.com"])
    ])
    error_message = "two statements, each web-identity only, with one subject condition and the STS audience"
  }

  # StringLike is used only where the PR number forces it, and every wildcard sits in a refs/pull/*/merge.
  assert {
    condition = alltrue(flatten([
      for st in data.aws_iam_policy_document.trust.statement : [
        for c in st.condition : [
          for v in c.values : c.test == "StringLike" ? replace(v, "refs/pull/*/merge", "") == replace(replace(v, "refs/pull/*/merge", ""), "/[*?]/", "") : !can(regex("[*?]", v))
        ] if c.variable == "token.actions.githubusercontent.com:sub"
      ]
    ]))
    error_message = "no wildcard but the pull request number"
  }
}

run "no_non_prod_or_plan_subject_matches_a_prod_subject" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  # Every subject of the non-prod and plan roles, as an anchored regex (StringLike: * any run, `:` included, ? one character), against
  # every subject a prod job could carry: the default shape (a template reset brings it back), and the customised shape of a prod-environment job of either deploy
  # workflow from main, another branch or a pull request.
  assert {
    condition = alltrue(flatten([
      for v in flatten([
        for st in concat(data.aws_iam_policy_document.trust.statement, data.aws_iam_policy_document.trust_plan.statement) : [
          for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"
        ]
        ]) : [
        for p in [
          "repo:acme/club:environment:prod",
          "repo:acme/club:environment:prod:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
          "repo:acme/club:environment:prod:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy-web.yml@refs/heads/main",
          "repo:acme/club:environment:prod:ref:refs/heads/evil:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/evil",
          "repo:acme/club:environment:prod:ref:refs/pull/7/merge:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/pull/7/merge",
        ] : !can(regex("^${replace(replace(replace(v, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", p))
      ]
    ]))
    error_message = "a non-prod or plan subject matches a prod subject"
  }

  # StringLike's `*` matches ANY characters, `:` included: the preview pattern accepts a subject whose PR-number slot carries extra
  # `:`-separated fields. Safe only because GitHub sets `ref` and encodes a `:` inside a claim value as %3A (docs/setup/release.md).
  assert {
    condition = anytrue([
      for v in flatten([for st in data.aws_iam_policy_document.trust.statement : [for c in st.condition : c.values if c.test == "StringLike"]]) :
      can(regex("^${replace(replace(replace(v, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", "repo:acme/club:pull_request:ref:refs/pull/1:environment:prod/merge:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/pull/1/merge"))
    ])
    error_message = "the evaluator no longer models StringLike's `*` as crossing `:` (it must, to stay faithful to IAM)"
  }
}

run "the_patterns_refuse_another_workflow_branch_or_environment" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  # Subjects GitHub would issue under the customised template to jobs that must get no role here: another workflow on a pull request,
  # the plan workflow (its own role), a workflow on another branch, a job that declares staging from another branch, a pull request job
  # that declares staging, a recreated environment's job from another workflow.
  assert {
    condition = alltrue([
      for p in [
        "repo:acme/club:pull_request:ref:refs/pull/7/merge:job_workflow_ref:acme/club/.github/workflows/evil.yml@refs/pull/7/merge",
        "repo:acme/club:pull_request:ref:refs/pull/7/merge:job_workflow_ref:acme/club/.github/workflows/terraform-plan.yml@refs/pull/7/merge",
        "repo:acme/club:ref:refs/heads/evil:ref:refs/heads/evil:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/heads/evil",
        "repo:acme/club:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/evil.yml@refs/heads/main",
        "repo:acme/club:environment:staging:ref:refs/heads/evil:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/evil",
        "repo:acme/club:environment:staging:ref:refs/pull/7/merge:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/pull/7/merge",
        "repo:acme/club:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/evil.yml@refs/heads/main",
        # T-0076: the staging deploy itself, which runs as zuz-github-staging-deploy.
        "repo:acme/club:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
        "repo:acme/club:ref:refs/heads/evil:ref:refs/heads/evil:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/heads/main",
        "repo:other/club:pull_request:ref:refs/pull/7/merge:job_workflow_ref:other/club/.github/workflows/preview.yml@refs/pull/7/merge",
        ] : alltrue(flatten([
          for st in data.aws_iam_policy_document.trust.statement : [
            for c in st.condition : [
              for v in c.values : !can(regex("^${replace(replace(replace(v, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", p))
            ] if c.variable == "token.actions.githubusercontent.com:sub"
          ]
      ]))
    ])
    error_message = "the non-prod role trusts a subject from another workflow, branch, environment or repository"
  }

  # And the ones it must get: release on main, the web deploy on staging from main, and preview on any pull request number.
  assert {
    condition = alltrue([
      for p in [
        "repo:acme/club:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/heads/main",
        "repo:acme/club:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy-web.yml@refs/heads/main",
        "repo:acme/club:pull_request:ref:refs/pull/1234/merge:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/pull/1234/merge",
        ] : anytrue(flatten([
          for st in data.aws_iam_policy_document.trust.statement : [
            for c in st.condition : [
              for v in c.values : can(regex("^${replace(replace(replace(v, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", p))
            ] if c.variable == "token.actions.githubusercontent.com:sub"
          ]
      ]))
    ])
    error_message = "the non-prod role refuses a subject it must trust"
  }

  # The plan role: terraform-plan.yml on any pull request, nothing else.
  assert {
    condition = alltrue([
      for p in [
        "repo:acme/club:pull_request:ref:refs/pull/7/merge:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/pull/7/merge",
        "repo:acme/club:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/terraform-plan.yml@refs/heads/main",
        "repo:acme/club:environment:staging:ref:refs/pull/7/merge:job_workflow_ref:acme/club/.github/workflows/terraform-plan.yml@refs/pull/7/merge",
        "repo:acme/club:pull_request",
      ] : !can(regex("^${replace(replace(replace(one(one([for c in one(data.aws_iam_policy_document.trust_plan.statement).condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"])), "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", p))
    ]) && can(regex("^${replace(replace(replace(one(one([for c in one(data.aws_iam_policy_document.trust_plan.statement).condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"])), "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", "repo:acme/club:pull_request:ref:refs/pull/42/merge:job_workflow_ref:acme/club/.github/workflows/terraform-plan.yml@refs/pull/42/merge"))
    error_message = "the plan role trusts terraform-plan.yml on a pull request and nothing else"
  }
}

run "the_non_prod_role_takes_another_workflow_in_the_same_shape" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  variables {
    ci_workflow_subjects = [
      { workflow = "release.yml", context = "ref:refs/heads/main" },
      { workflow = "preview.yml", context = "pull_request" },
      { workflow = "smoke.yaml", context = "pull_request" },
    ]
  }

  assert {
    condition = toset(flatten([
      for st in data.aws_iam_policy_document.trust.statement : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"]
      ])) == toset([
      "repo:acme/club:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/heads/main",
      "repo:acme/club:pull_request:ref:refs/pull/*/merge:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/pull/*/merge",
      "repo:acme/club:pull_request:ref:refs/pull/*/merge:job_workflow_ref:acme/club/.github/workflows/smoke.yaml@refs/pull/*/merge",
    ])
    error_message = "each entry renders in the customised shape"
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
    ])) == toset(["arn:aws:iam::222222222222:role/zuz-deploy"])
    error_message = "the non-prod role may assume staging's deploy role only"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.ci.statement : s.resources if s.sid == "TerraformStateObjects"
    ])) == toset(["arn:aws:s3:::tfstate/preview/*"])
    error_message = "the non-prod role reaches the previews' state only: not staging's (T-0076), not prod's"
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
    ])) == toset(["arn:aws:iam::333333333333:role/zuz-deploy", "arn:aws:iam::222222222222:role/zuz-deploy"])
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
    ci_workflow_subjects = [
      { workflow = "release.yml", context = "ref:refs/heads/main" },
      { workflow = "deploy.yml", context = "environment:prod" },
    ]
  }

  expect_failures = [var.ci_workflow_subjects]
}

run "the_non_prod_role_cannot_be_given_a_prod_workflow" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    ci_workflow_subjects = [{ workflow = "deploy-prod.yml", context = "ref:refs/heads/main" }]
  }

  expect_failures = [var.ci_workflow_subjects]
}

run "the_non_prod_role_cannot_be_given_another_branch" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    ci_workflow_subjects = [{ workflow = "release.yml", context = "ref:refs/heads/release" }]
  }

  expect_failures = [var.ci_workflow_subjects]
}

run "the_non_prod_role_cannot_be_given_a_workflow_path" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    ci_workflow_subjects = [{ workflow = "../other/release.yml", context = "ref:refs/heads/main" }]
  }

  expect_failures = [var.ci_workflow_subjects]
}

run "the_non_prod_role_cannot_be_given_a_wildcard_subject" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    ci_workflow_subjects = [{ workflow = "*.yml", context = "environment:*" }]
  }

  expect_failures = [var.ci_workflow_subjects]
}

run "the_non_prod_role_cannot_be_given_prod_state" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    state_object_keys = ["preview/*", "envs/prod.tfstate"]
  }

  expect_failures = [var.state_object_keys]
}

run "the_two_roles_must_differ" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    prod_role_name = "zuz-github-ci"
  }

  expect_failures = [aws_iam_role.ci_prod]
}

run "the_non_prod_role_cannot_list_prod_s_deploy_role" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    assumable_role_arns = ["arn:aws:iam::222222222222:role/zuz-deploy", "arn:aws:iam::333333333333:role/zuz-deploy"]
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
    ])) == toset(["tfstate/preview/**"])
    error_message = "the non-prod role locks only the previews' states (the -md5 digest item included), not staging's (T-0076)"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.ci.statement : one([for c in s.condition : c.values if c.variable == "s3:prefix"]) if s.sid == "TerraformStateBucket"
    ])) == toset(["preview/**", "env:/*"])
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

  override_data {
    target = data.aws_iam_policy_document.trust_plan
    values = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[],\"Id\":\"trust-plan\"}"
    }
  }

  override_data {
    target = data.aws_iam_policy_document.plan
    values = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[],\"Id\":\"policy-plan\"}"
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

  assert {
    condition     = aws_iam_role.plan.assume_role_policy == data.aws_iam_policy_document.trust_plan.json && aws_iam_role_policy.plan.policy == data.aws_iam_policy_document.plan.json
    error_message = "the plan role carries its own trust and permissions (T-0094)"
  }

  override_data {
    target = data.aws_iam_policy_document.trust_staging_deploy
    values = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[],\"Id\":\"trust-staging-deploy\"}"
    }
  }

  override_data {
    target = data.aws_iam_policy_document.staging_deploy
    values = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[],\"Id\":\"policy-staging-deploy\"}"
    }
  }

  assert {
    condition     = aws_iam_role.staging_deploy.assume_role_policy == data.aws_iam_policy_document.trust_staging_deploy.json && aws_iam_role_policy.staging_deploy.policy == data.aws_iam_policy_document.staging_deploy.json
    error_message = "the staging-deploy role carries its own trust and permissions (T-0076)"
  }
}

# ---- the plan role (T-0094) ------------------------------------------------------------------------------------------

run "the_plan_role_trusts_exactly_pull_request" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = toset(one([
      for c in one(data.aws_iam_policy_document.trust_plan.statement).condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"
    ])) == toset(["repo:acme/club:pull_request:ref:refs/pull/*/merge:job_workflow_ref:acme/club/.github/workflows/terraform-plan.yml@refs/pull/*/merge"])
    error_message = "the plan role's subject is terraform-plan.yml on a pull request, in the customised shape (T-0074)"
  }

  assert {
    condition = toset([
      for c in one(data.aws_iam_policy_document.trust_plan.statement).condition : "${c.variable}=${c.test}"
    ]) == toset(["token.actions.githubusercontent.com:aud=StringEquals", "token.actions.githubusercontent.com:sub=StringLike"]) && toset(one(data.aws_iam_policy_document.trust_plan.statement).actions) == toset(["sts:AssumeRoleWithWebIdentity"])
    error_message = "the audience exact, the subject a pattern whose only wildcard is the PR number; web-identity assumption only"
  }

  assert {
    condition = toset(one([
      for c in one(data.aws_iam_policy_document.trust_plan.statement).condition : c.values if c.variable == "token.actions.githubusercontent.com:aud"
    ])) == toset(["sts.amazonaws.com"])
    error_message = "the audience is STS"
  }

  assert {
    condition     = aws_iam_role.plan.name == "zuz-github-plan" && aws_iam_role.plan.name != aws_iam_role.ci.name && aws_iam_role.plan.name != aws_iam_role.ci_prod.name
    error_message = "the plan role is its own role"
  }

  # Adding the plan role widens no other trust: no CI role trusts terraform-plan.yml.
  assert {
    condition = length([
      for v in flatten([
        for st in concat(data.aws_iam_policy_document.trust.statement, data.aws_iam_policy_document.trust_prod.statement) : [
          for c in try(tolist(st.condition), []) : c.values if c.variable == "token.actions.githubusercontent.com:sub"
        ]
      ]) : v if strcontains(v, "terraform-plan.yml")
    ]) == 0
    error_message = "the CI roles' trusts do not name the plan workflow"
  }
}

run "the_plan_role_reads_staging_state_only_and_assumes_staging_zuz_plan_only" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = toset(flatten([
      for s in data.aws_iam_policy_document.plan.statement : s.actions
      ])) == toset([
      "sts:AssumeRole", "s3:ListBucket", "s3:GetObject", "dynamodb:GetItem", "kms:Decrypt", "route53:GetHostedZone", "route53:ListResourceRecordSets",
    ])
    error_message = "the plan role reads and assumes, nothing else: no PutObject, no DeleteObject, no lock-table write, no Encrypt, no record change"
  }

  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.plan.statement : length(setintersection(toset(s.actions), toset([
        "s3:PutObject", "s3:DeleteObject", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:UpdateItem", "kms:Encrypt", "kms:GenerateDataKey", "sts:TagSession", "route53:ChangeResourceRecordSets",
      ]))) == 0
    ])
    error_message = "no write action of any kind"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.plan.statement : s.resources if s.sid == "TerraformStateRead"
    ])) == toset(["arn:aws:s3:::tfstate/envs/staging.tfstate"])
    error_message = "the plan role reads staging's state object only"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.plan.statement : one([for c in s.condition : c.values if c.variable == "dynamodb:LeadingKeys"]) if s.sid == "TerraformStateDigestRead"
    ])) == toset(["tfstate/envs/staging.tfstate-md5"])
    error_message = "the lock table is read for staging's state digest only"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.plan.statement : one([for c in s.condition : c.values if c.variable == "s3:prefix"]) if s.sid == "TerraformStateBucket"
    ])) == toset(["envs/staging.tfstate*", "env:/*"])
    error_message = "the plan role lists only staging's state prefix"
  }

  # ForAllValues passes a request with no prefix at all (an empty set), which would list every key in the bucket, prod's too.
  assert {
    condition = toset(flatten([
      for s in data.aws_iam_policy_document.plan.statement : [for c in s.condition : c.test if c.variable == "s3:prefix"] if s.sid == "TerraformStateBucket"
    ])) == toset(["StringLike"])
    error_message = "the listing condition is a plain StringLike on s3:prefix, so a request without a prefix is refused"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.plan.statement : s.resources if s.sid == "AssumeStagingPlanRole"
    ])) == toset(["arn:aws:iam::222222222222:role/zuz-plan"])
    error_message = "the plan role may assume staging's zuz-plan only (not zuz-deploy, nothing in prod's account)"
  }

  assert {
    condition = alltrue(flatten([
      for s in data.aws_iam_policy_document.plan.statement : [
        for r in concat(tolist(s.resources), flatten([for c in s.condition : tolist(c.values)])) : !can(regex("(?i)prod|333333333333|zuz-deploy", r))
      ]
    ]))
    error_message = "no prod resource, no prod account and no deploy role anywhere in the plan role's policy"
  }
}

run "the_plan_role_cannot_take_the_ci_role_name" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    plan_role_name = "zuz-github-ci"
  }

  expect_failures = [aws_iam_role.plan]
}

run "the_plan_role_cannot_take_the_prod_role_name" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    plan_role_name = "zuz-github-ci-prod"
  }

  expect_failures = [aws_iam_role.plan]
}

run "the_plan_role_cannot_assume_a_role_in_prod_s_account" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    plan_assumable_role_arn = "arn:aws:iam::333333333333:role/zuz-plan"
  }

  expect_failures = [var.plan_assumable_role_arn]
}

run "the_plan_role_cannot_assume_a_deploy_role" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    plan_assumable_role_arn = "arn:aws:iam::222222222222:role/zuz-deploy"
  }

  expect_failures = [var.plan_assumable_role_arn]
}

run "the_plan_role_cannot_read_prod_state" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    plan_state_object_key = "envs/prod.tfstate"
  }

  expect_failures = [var.plan_state_object_key]
}

# ---- the staging-deploy role (T-0076) --------------------------------------------------------------------------------

run "the_staging_deploy_role_trusts_exactly_deploy_yml_on_staging" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition     = aws_iam_role.staging_deploy.name == "zuz-github-staging-deploy" && length(data.aws_iam_policy_document.trust_staging_deploy.statement) == 1
    error_message = "the staging-deploy role is zuz-github-staging-deploy, with one trust statement"
  }

  assert {
    condition = toset(flatten([
      for st in data.aws_iam_policy_document.trust_staging_deploy.statement : [for c in st.condition : "${c.variable}=${c.test}"]
      ])) == toset(["token.actions.githubusercontent.com:aud=StringEquals", "token.actions.githubusercontent.com:sub=StringEquals"]) && alltrue([
      for st in data.aws_iam_policy_document.trust_staging_deploy.statement :
      toset(st.actions) == toset(["sts:AssumeRoleWithWebIdentity"]) && length(st.condition) == 2 &&
      toset(one([for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:aud"])) == toset(["sts.amazonaws.com"]) &&
      alltrue([for p in st.principals : p.type == "Federated" && toset(p.identifiers) == toset(["arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com"])])
    ])
    error_message = "web identity from the GitHub provider only, the STS audience, and the subject by StringEquals: no StringLike"
  }

  assert {
    condition = toset(flatten([
      for st in data.aws_iam_policy_document.trust_staging_deploy.statement : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"]
      ])) == toset([
      "repo:acme/club:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
    ])
    error_message = "the staging-deploy role trusts exactly one subject: deploy.yml on environment:staging from main"
  }

  assert {
    condition = alltrue(flatten([
      for st in data.aws_iam_policy_document.trust_staging_deploy.statement : [
        for c in st.condition : [
          for v in c.values : !strcontains(v, "pull_request") && !strcontains(v, "deploy-web.yml") && !startswith(v, "repo:acme/club:ref:refs/heads/main") && !can(regex("[*?]", v))
        ] if c.variable == "token.actions.githubusercontent.com:sub"
      ]
    ]))
    error_message = "no pull_request subject, no ref:refs/heads/main (no-environment) subject, no deploy-web.yml and no wildcard"
  }
}

# THE REF PIN. The GitHub environments have no protection rules on this plan, so only the ref keeps a pull request or a branch that
# edits deploy.yml and declares `environment: staging` out of the role.
run "the_staging_deploy_role_is_pinned_to_main" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = alltrue(flatten([
      for st in data.aws_iam_policy_document.trust_staging_deploy.statement : [
        for c in st.condition : [
          for v in c.values : strcontains(v, ":ref:refs/heads/main:") && endswith(v, "deploy.yml@refs/heads/main")
        ] if c.variable == "token.actions.githubusercontent.com:sub"
      ]
    ]))
    error_message = "the trusted subject contains :ref:refs/heads/main: and ends in deploy.yml@refs/heads/main"
  }

  # Refused: not equal to the trusted value, and matched by no value of the role read as a pattern either.
  assert {
    condition = alltrue([
      for p in [
        "repo:acme/club:environment:staging:ref:refs/pull/1/merge:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/pull/1/merge",
        "repo:acme/club:environment:staging:ref:refs/heads/other:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/other",
        "repo:acme/club:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy-web.yml@refs/heads/main",
        "repo:acme/club:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/preview.yml@refs/heads/main",
        ] : alltrue(flatten([
          for st in data.aws_iam_policy_document.trust_staging_deploy.statement : [
            for c in st.condition : [
              for v in c.values : v != p && !can(regex("^${replace(replace(replace(v, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", p))
            ] if c.variable == "token.actions.githubusercontent.com:sub"
          ]
      ]))
    ])
    error_message = "the staging-deploy role trusts deploy.yml on staging from a pull request or another branch, or another workflow on main"
  }
}

# THE HEADLINE. The non-prod role, which every pull-request preview job assumes, no longer trusts deploy.yml on environment:staging, and
# no subject or pattern of the non-prod, plan or prod roles matches the staging-deploy subject.
run "no_other_role_trusts_the_staging_deploy_subject" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = var.staging_deploy_cutover && !anytrue([
      for v in flatten([
        for st in data.aws_iam_policy_document.trust.statement : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"]
      ]) : strcontains(v, ":environment:staging:") && strcontains(v, "/deploy.yml@")
    ])
    error_message = "after the cut-over the non-prod role still trusts deploy.yml on environment:staging"
  }

  # Anchored-regex probe (StringLike semantics) of every subject value of the non-prod and plan roles against the staging-deploy subject.
  assert {
    condition = !anytrue([
      for v in flatten([
        for st in concat(data.aws_iam_policy_document.trust.statement, data.aws_iam_policy_document.trust_plan.statement) : [
          for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"
        ]
        ]) : can(regex("^${replace(replace(replace(v, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$",
      "repo:acme/club:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main"))
    ])
    error_message = "a subject or pattern of the non-prod or plan role matches deploy.yml on environment:staging"
  }

  # The prod trust, read with the evaluator of the first run (Deny ignored): no Allow admits the staging-deploy subject.
  assert {
    condition = !anytrue([
      for st in data.aws_iam_policy_document.trust_prod.statement : (
        (st.effect == null || st.effect == "Allow") &&
        length(setintersection(toset(st.actions), toset(["sts:AssumeRoleWithWebIdentity", "sts:*", "*"]))) > 0 &&
        anytrue([
          for p in try(tolist(st.principals), []) : p.type == "*" || contains(p.identifiers, "*") || (p.type == "Federated" && (contains(p.identifiers, "*") || contains(p.identifiers, "arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com")))
        ]) &&
        alltrue([
          for c in try(tolist(st.condition), []) : c.test == "StringEquals" ? contains(c.values, "repo:acme/club:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main") : (
            c.test == "StringLike" ? anytrue([for v in c.values : can(regex("^${replace(replace(replace(v, "/([.+^$()\\[\\]{}|\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$", "repo:acme/club:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main"))]) : true
          ) if c.variable == "token.actions.githubusercontent.com:sub"
        ])
      )
    ])
    error_message = "the prod role's trust admits the staging-deploy subject"
  }
}

run "the_staging_deploy_role_assumes_staging_s_deploy_roles_and_writes_staging_state_only" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = toset(flatten([
      for s in data.aws_iam_policy_document.staging_deploy.statement : s.actions
      ])) == toset([
      "sts:AssumeRole", "sts:TagSession",
      "s3:ListBucket", "s3:GetBucketVersioning", "s3:GetObject", "s3:PutObject", "s3:DeleteObject",
      "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:DescribeTable",
      "kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey", "kms:DescribeKey",
      "route53:ChangeResourceRecordSets", "route53:ListResourceRecordSets", "route53:GetHostedZone",
      "route53:GetChange",
    ])
    error_message = "the staging-deploy role assumes, keeps staging's state, changes staging's records and waits on its changes, nothing else"
  }

  assert {
    condition = alltrue(flatten([
      for s in data.aws_iam_policy_document.staging_deploy.statement : [for a in s.actions : !startswith(a, "ecr:") && !startswith(a, "inspector2:") && !startswith(a, "ssm:")]
    ]))
    error_message = "no ECR action, no inspector2 and no ssm (the release record /zuz/release/* is read by the verify job as zuz-github-ci)"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.staging_deploy.statement : s.resources if s.sid == "AssumeStagingDeployRoles"
    ])) == toset(["arn:aws:iam::222222222222:role/zuz-deploy", "arn:aws:iam::222222222222:role/zuz-deploy-record"])
    error_message = "the staging-deploy role assumes staging's zuz-deploy and zuz-deploy-record, nothing else"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.staging_deploy.statement : s.resources if s.sid == "TerraformStateObjects"
    ])) == toset(["arn:aws:s3:::tfstate/envs/staging.tfstate"])
    error_message = "the staging-deploy role reaches staging's state object only: no preview/*, no prod"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.staging_deploy.statement : one([for c in s.condition : c.values if c.variable == "dynamodb:LeadingKeys"]) if s.sid == "TerraformStateLock"
      ])) == toset(["tfstate/envs/staging.tfstate*"]) && toset(one([
      for s in data.aws_iam_policy_document.staging_deploy.statement : one([for c in s.condition : c.values if c.variable == "s3:prefix"]) if s.sid == "TerraformStateBucket"
    ])) == toset(["envs/staging.tfstate*", "env:/*"])
    error_message = "the staging-deploy role locks and lists staging's state only, like the non-prod role's statements"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.staging_deploy.statement : one([for c in s.condition : c.values if c.variable == "route53:ChangeResourceRecordSetsNormalizedRecordNames"]) if s.sid == "Route53Records"
      ])) == toset(["staging.example.com", "*.staging.example.com"]) && alltrue([
      for s in data.aws_iam_policy_document.staging_deploy.statement : one(s.condition).test == "ForAllValues:StringLike" if s.sid == "Route53Records"
    ])
    error_message = "record changes only at the staging domain and under it (the non-prod role's condition)"
  }

  assert {
    condition = alltrue(flatten([
      for s in data.aws_iam_policy_document.staging_deploy.statement : [
        for r in concat(tolist(s.resources), flatten([for c in s.condition : tolist(c.values)])) : !can(regex("(?i)prod|333333333333|preview", r))
      ]
    ]))
    error_message = "no prod resource, no prod account and no preview state anywhere in the staging-deploy role's policy"
  }
}

run "the_record_role_is_assumable_from_the_staging_deploy_role_alone" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  assert {
    condition = !anytrue(flatten([
      for s in concat(data.aws_iam_policy_document.ci.statement, data.aws_iam_policy_document.ci_prod.statement, data.aws_iam_policy_document.plan.statement) : [
        for r in concat(tolist(s.resources), flatten([for c in s.condition : tolist(c.values)])) : strcontains(r, "zuz-deploy-record")
      ]
    ]))
    error_message = "staging's zuz-deploy-record appears in a statement of the non-prod, prod or plan role"
  }
}

run "the_non_prod_role_cannot_be_given_the_staging_deploy_subject" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    ci_workflow_subjects = [
      { workflow = "deploy.yml", context = "ref:refs/heads/main" },
      { workflow = "deploy.yml", context = "environment:staging" },
      { workflow = "preview.yml", context = "pull_request" },
    ]
  }

  expect_failures = [var.ci_workflow_subjects]
}

run "the_non_prod_role_cannot_be_given_staging_state" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    state_object_keys = ["preview/*", "envs/staging.tfstate"]
  }

  expect_failures = [var.state_object_keys]
}

run "the_non_prod_role_cannot_be_given_a_pattern_over_staging_state" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    state_object_keys = ["preview/*", "envs/*"]
  }

  expect_failures = [var.state_object_keys]
}

run "the_non_prod_role_cannot_assume_the_record_role" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    assumable_role_arns = ["arn:aws:iam::222222222222:role/zuz-deploy", "arn:aws:iam::222222222222:role/zuz-deploy-record"]
  }

  expect_failures = [var.assumable_role_arns]
}

run "the_plan_role_cannot_assume_the_record_role" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    plan_assumable_role_arn = "arn:aws:iam::222222222222:role/zuz-deploy-record"
  }

  expect_failures = [var.plan_assumable_role_arn]
}

run "the_staging_deploy_role_cannot_assume_prod_s_deploy_role" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    staging_deploy_assumable_role_arns = ["arn:aws:iam::222222222222:role/zuz-deploy-record", "arn:aws:iam::333333333333:role/zuz-deploy"]
  }

  expect_failures = [var.staging_deploy_assumable_role_arns]
}

run "the_staging_deploy_role_cannot_take_the_ci_role_name" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    staging_deploy_role_name = "zuz-github-ci"
  }

  expect_failures = [aws_iam_role.staging_deploy]
}

run "the_staging_deploy_role_cannot_take_the_prod_role_name" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    staging_deploy_role_name = "zuz-github-ci-prod"
  }

  expect_failures = [aws_iam_role.staging_deploy]
}

run "the_staging_deploy_role_cannot_take_the_plan_role_name" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    staging_deploy_role_name = "zuz-github-plan"
  }

  expect_failures = [aws_iam_role.staging_deploy]
}

# TRANSITIONAL (T-0076 review). The module's default, staging_deploy_cutover = false (null takes the default: the variable is not
# nullable): the non-prod role keeps exactly its pre-T-0076 trust of deploy.yml on environment:staging and its access to staging's
# state, so applying envs/shared before T-0090 breaks no staging deploy. The staging-deploy role is already in its final shape, and
# the record role stays out of every other role.
run "before_the_cutover_the_non_prod_role_keeps_the_staging_deploy" {
  command = apply

  module {
    source = "./modules/oidc"
  }

  variables {
    staging_deploy_cutover = null
  }

  assert {
    condition     = var.staging_deploy_cutover == false
    error_message = "the cut-over is off by default (T-0090 turns it on)"
  }

  assert {
    condition = toset(flatten([
      for st in data.aws_iam_policy_document.trust.statement : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub" && c.test == "StringEquals"]
      ])) == toset([
      "repo:acme/club:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/release.yml@refs/heads/main",
      "repo:acme/club:ref:refs/heads/main:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
      "repo:acme/club:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
      "repo:acme/club:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy-web.yml@refs/heads/main",
    ])
    error_message = "before the cut-over the non-prod role's exact subjects are T-0074's, deploy.yml on staging included"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.ci.statement : s.resources if s.sid == "TerraformStateObjects"
      ])) == toset(["arn:aws:s3:::tfstate/envs/staging.tfstate", "arn:aws:s3:::tfstate/preview/*"]) && toset(one([
      for s in data.aws_iam_policy_document.ci.statement : one([for c in s.condition : c.values if c.variable == "dynamodb:LeadingKeys"]) if s.sid == "TerraformStateLock"
      ])) == toset(["tfstate/envs/staging.tfstate*", "tfstate/preview/**"]) && toset(one([
      for s in data.aws_iam_policy_document.ci.statement : one([for c in s.condition : c.values if c.variable == "s3:prefix"]) if s.sid == "TerraformStateBucket"
    ])) == toset(["envs/staging.tfstate*", "preview/**", "env:/*"])
    error_message = "before the cut-over the non-prod role keeps staging's state object, lock items and listing"
  }

  assert {
    condition = toset(flatten([
      for st in data.aws_iam_policy_document.trust_staging_deploy.statement : [for c in st.condition : c.values if c.variable == "token.actions.githubusercontent.com:sub"]
      ])) == toset([
      "repo:acme/club:environment:staging:ref:refs/heads/main:job_workflow_ref:acme/club/.github/workflows/deploy.yml@refs/heads/main",
    ]) && toset(one([for s in data.aws_iam_policy_document.staging_deploy.statement : s.resources if s.sid == "TerraformStateObjects"])) == toset(["arn:aws:s3:::tfstate/envs/staging.tfstate"])
    error_message = "the staging-deploy role has its final trust and state before the cut-over too"
  }

  assert {
    condition = !anytrue(flatten([
      for s in concat(data.aws_iam_policy_document.ci.statement, data.aws_iam_policy_document.ci_prod.statement, data.aws_iam_policy_document.plan.statement) : [
        for r in concat(tolist(s.resources), flatten([for c in s.condition : tolist(c.values)])) : strcontains(r, "zuz-deploy-record")
      ]
    ]))
    error_message = "staging's zuz-deploy-record is in no other role's statement before the cut-over either"
  }
}

run "the_non_prod_role_cannot_be_given_a_key_whose_prefix_reaches_staging_state" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    state_object_keys = ["preview/*", "envs/staging.tfstat"]
  }

  expect_failures = [var.state_object_keys]
}

run "the_non_prod_role_cannot_be_given_the_staging_key_stem" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    state_object_keys = ["preview/*", "envs/staging"]
  }

  expect_failures = [var.state_object_keys]
}

run "the_non_prod_role_cannot_be_given_the_envs_prefix" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    state_object_keys = ["preview/*", "envs/"]
  }

  expect_failures = [var.state_object_keys]
}

run "the_staging_deploy_role_cannot_be_given_another_state" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    staging_deploy_state_object_keys = ["envs/shared.tfstate"]
  }

  expect_failures = [var.staging_deploy_state_object_keys]
}

run "the_staging_deploy_role_cannot_be_given_a_second_state" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    staging_deploy_state_object_keys = ["envs/staging.tfstate", "preview/*"]
  }

  expect_failures = [var.staging_deploy_state_object_keys]
}

run "the_staging_deploy_role_cannot_assume_a_role_in_another_account" {
  command = plan

  module {
    source = "./modules/oidc"
  }

  variables {
    staging_deploy_assumable_role_arns = ["arn:aws:iam::555555555555:role/zuz-deploy", "arn:aws:iam::222222222222:role/zuz-deploy-record"]
  }

  expect_failures = [var.staging_deploy_assumable_role_arns]
}

# envs/staging's zuz-plan: trusts the plan role alone, ReadOnlyAccess, and an explicit deny on every data read. Only the plan role's
# resources are planned (a targeted plan against the mocks: nothing is applied, so nothing needs cleaning up), so the rest of the root
# needs no stand-ins.
run "staging_zuz_plan_denies_every_data_read" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    account_id              = "444444444444"
    shared_account_id       = "111111111111"
    hosted_zone_id          = "Z0000000000000000000"
    ecr_registry            = "111111111111.dkr.ecr.il-central-1.amazonaws.com"
    image_tag               = "abc1234"
    locked_backup_vault_arn = "arn:aws:backup:il-central-1:111111111111:backup-vault:zuz-locked"
    temporal_address        = "temporal.zuz.internal:7233"
    temporal_namespace      = "zuz"
    admin_oidc_issuer       = "https://identitycenter.example/oidc"
    admin_oidc_client_id    = "zuz-admin"
    admin_oidc_jwks_url     = "https://identitycenter.example/oidc/keys"
    pager_endpoint          = "https://events.pager.example/integration/test/enqueue"
    region                  = "il-central-1"
  }

  plan_options {
    target = [aws_iam_role.plan, aws_iam_role_policy_attachment.plan_read_only, aws_iam_role_policy.plan_deny]
  }

  assert {
    condition     = aws_iam_role.plan.name == "zuz-plan"
    error_message = "the role the plan role assumes is staging's zuz-plan"
  }

  assert {
    condition = toset(flatten([
      for s in data.aws_iam_policy_document.plan_trust.statement : flatten([for p in s.principals : tolist(p.identifiers)])
    ])) == toset(["arn:aws:iam::111111111111:role/zuz-github-plan"]) && toset(one(data.aws_iam_policy_document.plan_trust.statement).actions) == toset(["sts:AssumeRole"])
    error_message = "zuz-plan trusts the shared account's zuz-github-plan alone (not the CI roles)"
  }

  assert {
    condition     = aws_iam_role_policy_attachment.plan_read_only.policy_arn == "arn:aws:iam::aws:policy/ReadOnlyAccess"
    error_message = "zuz-plan reads configuration through ReadOnlyAccess"
  }

  assert {
    condition = length(setsubtract(toset([
      "secretsmanager:GetSecretValue", "secretsmanager:BatchGetSecretValue", "kms:Decrypt", "s3:GetObject*", "dynamodb:GetItem",
      "dynamodb:BatchGetItem", "dynamodb:Query", "dynamodb:Scan", "dynamodb:PartiQL*", "logs:GetLogEvents", "logs:FilterLogEvents",
      "logs:StartQuery", "logs:GetQueryResults", "lambda:GetFunction", "ec2:GetPasswordData", "sqs:ReceiveMessage",
      "rds:DownloadDBLogFilePortion", "ecr:GetDownloadUrlForLayer", "ecr:BatchGetImage",
      "rds:DownloadCompleteDBLogFile", "logs:StartLiveTail", "lambda:GetFunctionConfiguration", "ssm:GetCommandInvocation",
      "dynamodb:GetRecords", "kinesis:GetRecords", "athena:GetQueryResults", "cognito-identity:GetCredentialsForIdentity",
      "s3:GetDataAccess", "es:ESHttpGet", "pi:GetDimensionKeyDetails", "lightsail:GetBucketAccessKeys",
      # Secret material and personal data that ReadOnlyAccess v192 returns through describe/list calls (AdminGet* covers AdminGetUser).
      "apigateway:GET", "cognito-idp:ListUsers", "cognito-idp:ListUsersInGroup", "cognito-idp:AdminGet*",
      "cognito-idp:DescribeUserPoolClient", "states:DescribeExecution", "states:GetExecutionHistory",
      "ec2:DescribeLaunchTemplateVersions", "ec2:DescribeInstanceAttribute", "codebuild:BatchGetProjects",
      "codebuild:BatchGetBuilds", "glue:GetConnection", "glue:GetConnections", "cloudtrail:LookupEvents",
      "amplify:GetApp", "amplify:GetBranch", "appsync:ListApiKeys", "batch:DescribeJobDefinitions",
      "elasticbeanstalk:DescribeConfigurationSettings", "identitystore:DescribeUser", "identitystore:ListUsers",
      "mobiletargeting:GetEndpoint", "connect:DescribeUser", "ses:GetContact", "ses:ListContacts",
      ]), toset(one([
        for s in data.aws_iam_policy_document.plan_deny.statement : s.actions if s.sid == "DenyDataReads"
    ])))) == 0
    error_message = "the deny covers the card's list and the other data reads found in ReadOnlyAccess"
  }

  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.plan_deny.statement : s.effect == "Deny"
      ]) && toset(one([
        for s in data.aws_iam_policy_document.plan_deny.statement : s.resources if s.sid == "DenyDataReads"
    ])) == toset(["*"])
    error_message = "every statement denies, over every resource"
  }

  assert {
    condition = toset(one([
      for s in data.aws_iam_policy_document.plan_deny.statement : s.actions if s.sid == "DenyParameterValues"
      ])) == toset(["ssm:GetParameter*"]) && toset(one([
      for s in data.aws_iam_policy_document.plan_deny.statement : s.not_resources if s.sid == "DenyParameterValues"
      ])) == toset([
      "arn:aws:ssm:il-central-1:444444444444:parameter/zuz/staging/deployed-image-tag",
      "arn:aws:ssm:il-central-1:444444444444:parameter/zuz/staging/preview/*",
    ])
    error_message = "parameter values are denied except the deployed image tag and the preview exports this root manages"
  }

  assert {
    condition     = aws_iam_role_policy.plan_deny.role == "zuz-plan" && aws_iam_role_policy_attachment.plan_read_only.role == "zuz-plan"
    error_message = "the deny and ReadOnlyAccess are attached to zuz-plan"
  }

  assert {
    condition     = aws_iam_role_policy.plan_deny.policy == data.aws_iam_policy_document.plan_deny.json && aws_iam_role.plan.assume_role_policy == data.aws_iam_policy_document.plan_trust.json
    error_message = "zuz-plan carries the deny document and the trust document above"
  }
}

# The whole-root plan of envs/staging below needs the database's security group and the alarms module's outputs, which a mocked
# plan cannot know; the oidc module runs have no such modules, so these overrides do not touch them.
override_module {
  target = module.rds
  outputs = {
    address                = "zuz.cluster-0000.il-central-1.rds.amazonaws.com"
    port                   = 5432
    database_name          = "club"
    security_group_id      = "sg-0000000000000000d"
    instance_arn           = "arn:aws:rds:il-central-1:444444444444:db:zuz"
    instance_identifier    = "zuz"
    master_user_secret_arn = "arn:aws:secretsmanager:il-central-1:444444444444:secret:rds-master-AbCdEf"
    replica_address        = null
  }
}

override_module {
  target = module.alarms
  outputs = {
    pages_topic_arn    = "arn:aws:sns:il-central-1:444444444444:zuz-pages"
    tickets_topic_arn  = "arn:aws:sns:il-central-1:444444444444:zuz-tickets"
    kms_key_arn        = "arn:aws:kms:il-central-1:444444444444:key/00000000-0000-0000-0000-000000000000"
    dashboard_names    = ["zuz-money-path", "zuz-infrastructure"]
    alarm_descriptions = []
  }
}

# The refresh reads the task definitions (ecs:DescribeTaskDefinition stays allowed on zuz-plan), so a pull request could print every
# container's plain environment. That is safe only while no environment value comes from a sensitive input: secrets reach tasks as
# Secrets Manager references. A mocked whole-root plan of envs/staging checks every service's environment and the preview db tool.
run "staging_certificate_for_the_environment_check" {
  command = apply

  module {
    source = "./envs/staging"
  }

  variables {
    account_id              = "444444444444"
    shared_account_id       = "111111111111"
    hosted_zone_id          = "Z0000000000000000000"
    ecr_registry            = "111111111111.dkr.ecr.il-central-1.amazonaws.com"
    image_tag               = "abc1234"
    locked_backup_vault_arn = "arn:aws:backup:il-central-1:111111111111:backup-vault:zuz-locked"
    temporal_address        = "temporal.zuz.internal:7233"
    temporal_namespace      = "zuz"
    admin_oidc_issuer       = "https://identitycenter.example/oidc"
    admin_oidc_client_id    = "zuz-admin"
    admin_oidc_jwks_url     = "https://identitycenter.example/oidc/keys"
    pager_endpoint          = "https://events.pager.example/integration/test/enqueue"
    region                  = "il-central-1"
  }

  plan_options {
    target = [aws_acm_certificate.this]
  }
}

run "staging_container_environment_holds_no_sensitive_value" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    account_id              = "444444444444"
    shared_account_id       = "111111111111"
    hosted_zone_id          = "Z0000000000000000000"
    ecr_registry            = "111111111111.dkr.ecr.il-central-1.amazonaws.com"
    image_tag               = "abc1234"
    locked_backup_vault_arn = "arn:aws:backup:il-central-1:111111111111:backup-vault:zuz-locked"
    temporal_address        = "temporal.zuz.internal:7233"
    temporal_namespace      = "zuz"
    admin_oidc_issuer       = "https://identitycenter.example/oidc"
    admin_oidc_client_id    = "zuz-admin"
    admin_oidc_jwks_url     = "https://identitycenter.example/oidc/keys"
    pager_endpoint          = "https://events.pager.example/integration/test/enqueue"
    region                  = "il-central-1"
    markets                 = ["il", "us"]
  }

  assert {
    condition = alltrue(flatten([
      for m in concat(values(module.api), values(module.jit), values(module.worker), [module.admin, module.console]) : [
        for k, v in m.environment : !issensitive(v)
      ]
    ]))
    error_message = "no container environment value of a staging service comes from a sensitive input (secrets go in `secrets`, as ARNs)"
  }

  assert {
    condition = alltrue(flatten([
      for m in concat(values(module.api), values(module.jit), values(module.worker), [module.admin, module.console]) : [
        for k, v in m.environment : !can(regex("(?i)(password|passwd|secret|private_key|api_key|client_secret)$", k))
      ]
    ]))
    error_message = "no container environment variable is named like a secret"
  }

  assert {
    condition     = !issensitive(aws_ecs_task_definition.db_tool.container_definitions)
    error_message = "the preview db tool's container definition holds no sensitive value"
  }

  # T-0076: staging's zuz-deploy trusts exactly the non-prod role, the prod role (the gate reads the record) and the staging-deploy role.
  assert {
    condition = toset(flatten([
      for st in data.aws_iam_policy_document.deploy_trust.statement : [for p in st.principals : tolist(p.identifiers)]
      ])) == toset([
      "arn:aws:iam::111111111111:role/zuz-github-ci",
      "arn:aws:iam::111111111111:role/zuz-github-ci-prod",
      "arn:aws:iam::111111111111:role/zuz-github-staging-deploy",
    ])
    error_message = "staging's zuz-deploy trusts zuz-github-ci, zuz-github-ci-prod and zuz-github-staging-deploy, and nothing else (T-0076)"
  }
}

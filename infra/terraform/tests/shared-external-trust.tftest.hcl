# T-1271 (b), from the T-0039 review: staging's zuz-deploy (which every pull-request preview job reaches) may create a bounded zuz-*
# role, and IAM has no condition key on a trust policy's principals, so such a role could trust an account outside the organization or
# an outside identity provider: lasting access to staging from outside GitHub. envs/shared enables resource control policies (RCPs) and
# attaches zuz-staging-external-trust to the staging member account: a Deny, on staging's role/zuz-*, of
#   - sts:AssumeRole by any principal outside the organization (aws:PrincipalOrgID), AWS service principals left alone
#     (aws:PrincipalIsAWSService), as AWS's data-perimeter example EnforceOrgIdentities does;
#   - sts:AssumeRoleWithWebIdentity unless the token is GitHub's and its subject is this repository's (EnforceTrustedOIDCTenants):
#     a web identity has no aws:PrincipalOrgID, so the organization condition would refuse GitHub's OIDC federation outright;
#   - sts:AssumeRoleWithSAML (no staging zuz-* role trusts a SAML provider; zuz-deploy may create saml-provider/zuz-*).
# Ungated: every role deploy.yml (and every other workflow) assumes in staging is assumed by a club-shared role session, which is in the
# organization (the organization_principal probe), and RCPs do not bind club-shared, the management account.
#
# How it is proved. envs/shared evaluates the policy against fixed probes (request contexts with the expected verdict) and refuses the
# plan when the declared policy gets one wrong (a precondition on aws_organizations_policy.staging_external_trust). The same evaluator
# also judges the rendered JSON. A mocked plan cannot render JSON, so each run below supplies it through override_data: the first run
# gives the faithful rendering and proves it equal to the declared statements; the "broken" runs give a broken version of one condition
# and assert that the evaluator flags exactly the probes that version gets wrong. IAM's StringLike is evaluated as an anchored regex
# (`*` any run, `?` one character), condition keys case-insensitively, a missing key as AWS documents it (negated operators and
# ...IfExists true, the others false, Null by its value); an operator or element the evaluator does not know judges no probe (null),
# which is never read as "allowed".
# Not covered: RCPs bind nothing until envs/shared is applied; AWS's own evaluation is not run here (docs/setup/release.md has the
# post-apply check).

mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "us-east-1" }
  }
  # arn: envs/shared's module.ecr reads the caller's issuing role through aws_iam_session_context, which validates it (T-0086).
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111", arn = "arn:aws:sts::111111111111:assumed-role/admin/test" }
  }
  # ARNs are validated at plan time, so they must look real.
  mock_data "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::zuzime-tfstate" }
  }
  mock_data "aws_dynamodb_table" {
    defaults = { arn = "arn:aws:dynamodb:us-east-1:111111111111:table/zuzime-tfstate-lock" }
  }
  mock_data "aws_kms_alias" {
    defaults = { target_key_arn = "arn:aws:kms:us-east-1:111111111111:key/00000000-0000-0000-0000-000000000001" }
  }
  mock_resource "aws_ecr_repository" {
    defaults = { arn = "arn:aws:ecr:us-east-1:111111111111:repository/zuz/api" }
  }
  mock_resource "aws_route53_zone" {
    defaults = { arn = "arn:aws:route53:::hostedzone/Z000000000000" }
  }
  mock_resource "aws_iam_openid_connect_provider" {
    defaults = { arn = "arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::111111111111:role/mock" }
  }
}

# The organization and the member accounts get fixed ids, so the policy names staging's account and the organization's id.
override_resource {
  target = aws_organizations_organization.this
  values = { id = "o-test000000", roots = [{ id = "r-test", arn = "arn:aws:organizations::111111111111:root/o-test000000/r-test", name = "Root", policy_types = [] }] }
}

override_resource {
  target = aws_organizations_account.member["staging"]
  values = { id = "444444444444" }
}

override_resource {
  target = aws_organizations_account.member["prod"]
  values = { id = "555555555555" }
}

# The faithful rendering of the declared policy (what the AWS provider renders from envs/shared with the ids above and
# github_repository acme/club); the "broken" runs replace it.
override_data {
  target = data.aws_iam_policy_document.staging_external_trust
  values = {
    json = <<-EOT
      {"Version":"2012-10-17","Statement":[
        {"Sid":"DenyAssumeRoleOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
         "Resource":"arn:aws:iam::444444444444:role/zuz-*",
         "Condition":{"StringNotEqualsIfExists":{"aws:PrincipalOrgID":"o-test000000"},"BoolIfExists":{"aws:PrincipalIsAWSService":"false"}}},
        {"Sid":"DenyWebIdentityOtherThanGitHub","Effect":"Deny","Principal":"*","Action":"sts:AssumeRoleWithWebIdentity",
         "Resource":"arn:aws:iam::444444444444:role/zuz-*",
         "Condition":{"Null":{"token.actions.githubusercontent.com:sub":"true"}}},
        {"Sid":"DenyWebIdentityOutsideRepository","Effect":"Deny","Principal":"*","Action":"sts:AssumeRoleWithWebIdentity",
         "Resource":"arn:aws:iam::444444444444:role/zuz-*",
         "Condition":{"StringNotLikeIfExists":{"token.actions.githubusercontent.com:sub":"repo:acme/club:*"}}},
        {"Sid":"DenySamlFederation","Effect":"Deny","Principal":"*","Action":"sts:AssumeRoleWithSAML",
         "Resource":"arn:aws:iam::444444444444:role/zuz-*"}
      ]}
    EOT
  }
}

variables {
  shared_account_id    = "111111111111"
  github_repository    = "acme/club"
  dmarc_report_address = "dmarc@zuz.test"
  root_domain          = "zuz.test"
  member_accounts = {
    staging = { name = "club-staging", email = "aws+club-staging@zuz.test" }
    prod    = { name = "club-prod", email = "aws+club-prod@zuz.test" }
  }
}

# The organization and the member accounts are applied alone first (against the mocks), so their ids are known to the plan, as a real
# organization's are after its first apply.
run "shared_organization" {
  command = apply

  module {
    source = "./envs/shared"
  }

  plan_options {
    target = [aws_organizations_organization.this, aws_organizations_account.member]
  }
}

run "rcp_refuses_outside_principals_and_spares_the_organization" {
  command = plan

  module {
    source = "./envs/shared"
  }

  assert {
    condition     = toset(aws_organizations_organization.this.enabled_policy_types) == toset(["SERVICE_CONTROL_POLICY", "RESOURCE_CONTROL_POLICY"])
    error_message = "the organization enables resource control policies beside SCPs"
  }

  assert {
    condition = (
      aws_organizations_policy.staging_external_trust.name == "zuz-staging-external-trust" &&
      aws_organizations_policy.staging_external_trust.type == "RESOURCE_CONTROL_POLICY" &&
      aws_organizations_policy.staging_external_trust.content == data.aws_iam_policy_document.staging_external_trust.json
    )
    error_message = "zuz-staging-external-trust is a resource control policy whose content is the policy document"
  }

  assert {
    condition     = aws_organizations_policy_attachment.staging_external_trust.target_id == "444444444444"
    error_message = "the RCP is attached to the staging member account alone (not prod, not the root)"
  }

  assert {
    condition = toset([for s in data.aws_iam_policy_document.staging_external_trust.statement : s.sid]) == toset([
      "DenyAssumeRoleOutsideOrganization", "DenyWebIdentityOtherThanGitHub", "DenyWebIdentityOutsideRepository", "DenySamlFederation",
      ]) && alltrue([
      for s in data.aws_iam_policy_document.staging_external_trust.statement :
      s.effect == "Deny" && toset(s.resources) == toset(["arn:aws:iam::444444444444:role/zuz-*"]) &&
      length(s.principals) == 1 && alltrue([for p in s.principals : p.type == "*" && toset(p.identifiers) == toset(["*"])])
    ])
    error_message = "four Deny statements, Principal *, on staging's role/zuz-* alone"
  }

  # The organization statement: sts:AssumeRole alone. A web identity or SAML principal has no aws:PrincipalOrgID, so naming their
  # actions here would refuse GitHub's OIDC federation (the run "broken_card_literal_refuses_github_oidc"). sts:TagSession and
  # sts:SetSourceIdentity are left out on purpose: STS authorizes them only as part of an assume call, so the Deny of sts:AssumeRole
  # already refuses an outside caller's whole request, while listing them would refuse a federated session that carries tags.
  assert {
    condition = one([
      for s in data.aws_iam_policy_document.staging_external_trust.statement : toset(s.actions) if s.sid == "DenyAssumeRoleOutsideOrganization"
      ]) == toset(["sts:AssumeRole"]) && toset(flatten([
        for s in data.aws_iam_policy_document.staging_external_trust.statement : [
          for c in s.condition : "${c.test} ${c.variable} ${join(",", c.values)}"
        ] if s.sid == "DenyAssumeRoleOutsideOrganization"
      ])) == toset([
      "StringNotEqualsIfExists aws:PrincipalOrgID o-test000000",
      "BoolIfExists aws:PrincipalIsAWSService false",
    ])
    error_message = "DenyAssumeRoleOutsideOrganization denies sts:AssumeRole unless the principal is in the organization or an AWS service"
  }

  assert {
    condition = toset(flatten([
      for s in data.aws_iam_policy_document.staging_external_trust.statement : [
        for c in s.condition : "${s.sid} ${join(",", s.actions)} ${c.test} ${c.variable} ${join(",", c.values)}"
      ] if s.sid != "DenyAssumeRoleOutsideOrganization"
      ])) == toset([
      "DenyWebIdentityOtherThanGitHub sts:AssumeRoleWithWebIdentity Null token.actions.githubusercontent.com:sub true",
      "DenyWebIdentityOutsideRepository sts:AssumeRoleWithWebIdentity StringNotLikeIfExists token.actions.githubusercontent.com:sub repo:acme/club:*",
      ]) && one([
      for s in data.aws_iam_policy_document.staging_external_trust.statement : length(s.condition) == 0 && toset(s.actions) == toset(["sts:AssumeRoleWithSAML"]) if s.sid == "DenySamlFederation"
    ])
    error_message = "web identity only from GitHub (the sub key present) for this repository (repo:acme/club:*); no SAML federation"
  }

  # The rendering above is faithful: the same statements as declared, element by element.
  assert {
    condition = {
      for s in local.staging_external_trust_candidates.declared : s.sid => [s.deny, s.everyone, s.supported, sort(s.actions), sort(s.resources), sort([for c in s.conditions : "${c.op} ${c.key} ${join(",", sort(c.values))}"])]
      } == {
      for s in local.staging_external_trust_candidates.rendered : s.sid => [s.deny, s.everyone, s.supported, sort(s.actions), sort(s.resources), sort([for c in s.conditions : "${c.op} ${c.key} ${join(",", sort(c.values))}"])]
    }
    error_message = "the rendered policy this file supplies is the declared one"
  }

  assert {
    condition     = length(local.staging_external_trust_mismatches.declared) == 0 && length(local.staging_external_trust_mismatches.rendered) == 0
    error_message = "every probe gets its expected verdict (declared: ${join(", ", local.staging_external_trust_mismatches.declared)}; rendered: ${join(", ", local.staging_external_trust_mismatches.rendered)})"
  }

  # The verdicts themselves, so the probes cannot quietly change meaning.
  assert {
    condition = local.staging_external_trust_verdicts.declared == {
      outside_organization      = true
      outside_any_organization  = true
      organization_principal    = false
      aws_service               = false
      github_this_repository    = false
      github_other_owner        = true
      github_sibling_repository = true
      other_oidc_provider       = true
      saml_federation           = true
    }
    error_message = "outside principals, other identity providers, other repositories and SAML are refused; the organization's roles, AWS services and this repository's GitHub jobs are not"
  }
}

# Ungated: the back-out value of staging_deploy_cutover leaves the RCP in place (no role deploy.yml assumes is refused by it).
run "rcp_is_not_gated_on_the_cutover" {
  command = plan

  module {
    source = "./envs/shared"
  }

  variables {
    staging_deploy_cutover = false
  }

  assert {
    condition = (
      var.staging_deploy_cutover == false &&
      aws_organizations_policy.staging_external_trust.type == "RESOURCE_CONTROL_POLICY" &&
      aws_organizations_policy_attachment.staging_external_trust.target_id == "444444444444" &&
      length(local.staging_external_trust_mismatches.declared) == 0
    )
    error_message = "the RCP is planned with the cut-over off too"
  }
}

# ---- broken versions: each is flagged by exactly the probes it gets wrong ----------------------------------------------------------

# The card's literal design: one statement denying every assume action (with TagSession and SetSourceIdentity) outside the organization.
# A GitHub web identity has no aws:PrincipalOrgID, so this refuses this repository's OIDC federation.
run "broken_card_literal_refuses_github_oidc" {
  command = plan

  module {
    source = "./envs/shared"
  }

  override_data {
    target = data.aws_iam_policy_document.staging_external_trust
    values = {
      json = <<-EOT
        {"Version":"2012-10-17","Statement":[
          {"Sid":"DenyAssumeRoleOutsideOrganization","Effect":"Deny","Principal":"*",
           "Action":["sts:AssumeRole","sts:AssumeRoleWithSAML","sts:AssumeRoleWithWebIdentity","sts:TagSession","sts:SetSourceIdentity"],
           "Resource":"arn:aws:iam::444444444444:role/zuz-*",
           "Condition":{"StringNotEqualsIfExists":{"aws:PrincipalOrgID":"o-test000000"},"BoolIfExists":{"aws:PrincipalIsAWSService":"false"}}}
        ]}
      EOT
    }
  }

  assert {
    condition     = local.staging_external_trust_mismatches.rendered == tolist(["github_this_repository"]) && length(local.staging_external_trust_mismatches.declared) == 0
    error_message = "the card's literal statement is caught refusing this repository's GitHub jobs (got: ${join(", ", local.staging_external_trust_mismatches.rendered)})"
  }
}

# The AWS service exemption dropped: services could no longer assume the roles they run as (ECS tasks, RDS monitoring, Backup).
run "broken_without_the_service_exemption" {
  command = plan

  module {
    source = "./envs/shared"
  }

  override_data {
    target = data.aws_iam_policy_document.staging_external_trust
    values = {
      json = <<-EOT
        {"Version":"2012-10-17","Statement":[
          {"Sid":"DenyAssumeRoleOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
           "Resource":"arn:aws:iam::444444444444:role/zuz-*",
           "Condition":{"StringNotEqualsIfExists":{"aws:PrincipalOrgID":"o-test000000"}}},
          {"Sid":"DenyWebIdentityOtherThanGitHub","Effect":"Deny","Principal":"*","Action":"sts:AssumeRoleWithWebIdentity",
           "Resource":"arn:aws:iam::444444444444:role/zuz-*","Condition":{"Null":{"token.actions.githubusercontent.com:sub":"true"}}},
          {"Sid":"DenyWebIdentityOutsideRepository","Effect":"Deny","Principal":"*","Action":"sts:AssumeRoleWithWebIdentity",
           "Resource":"arn:aws:iam::444444444444:role/zuz-*","Condition":{"StringNotLikeIfExists":{"token.actions.githubusercontent.com:sub":"repo:acme/club:*"}}},
          {"Sid":"DenySamlFederation","Effect":"Deny","Principal":"*","Action":"sts:AssumeRoleWithSAML","Resource":"arn:aws:iam::444444444444:role/zuz-*"}
        ]}
      EOT
    }
  }

  assert {
    condition     = local.staging_external_trust_mismatches.rendered == tolist(["aws_service"])
    error_message = "without BoolIfExists aws:PrincipalIsAWSService the service probe is refused (got: ${join(", ", local.staging_external_trust_mismatches.rendered)})"
  }
}

# The organization condition inverted (StringEqualsIfExists): the organization's own roles refused, outside accounts admitted.
run "broken_organization_condition_inverted" {
  command = plan

  module {
    source = "./envs/shared"
  }

  override_data {
    target = data.aws_iam_policy_document.staging_external_trust
    values = {
      json = <<-EOT
        {"Version":"2012-10-17","Statement":[
          {"Sid":"DenyAssumeRoleOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
           "Resource":"arn:aws:iam::444444444444:role/zuz-*",
           "Condition":{"StringEqualsIfExists":{"aws:PrincipalOrgID":"o-test000000"},"BoolIfExists":{"aws:PrincipalIsAWSService":"false"}}},
          {"Sid":"DenyWebIdentityOtherThanGitHub","Effect":"Deny","Principal":"*","Action":"sts:AssumeRoleWithWebIdentity",
           "Resource":"arn:aws:iam::444444444444:role/zuz-*","Condition":{"Null":{"token.actions.githubusercontent.com:sub":"true"}}},
          {"Sid":"DenyWebIdentityOutsideRepository","Effect":"Deny","Principal":"*","Action":"sts:AssumeRoleWithWebIdentity",
           "Resource":"arn:aws:iam::444444444444:role/zuz-*","Condition":{"StringNotLikeIfExists":{"token.actions.githubusercontent.com:sub":"repo:acme/club:*"}}},
          {"Sid":"DenySamlFederation","Effect":"Deny","Principal":"*","Action":"sts:AssumeRoleWithSAML","Resource":"arn:aws:iam::444444444444:role/zuz-*"}
        ]}
      EOT
    }
  }

  assert {
    condition     = local.staging_external_trust_mismatches.rendered == tolist(["organization_principal", "outside_organization"])
    error_message = "the inverted condition is caught on both sides (got: ${join(", ", local.staging_external_trust_mismatches.rendered)})"
  }
}

# The repository pattern without its closing colon (repo:acme/club*): acme/club-fork's jobs are admitted.
run "broken_repository_pattern_admits_a_sibling" {
  command = plan

  module {
    source = "./envs/shared"
  }

  override_data {
    target = data.aws_iam_policy_document.staging_external_trust
    values = {
      json = <<-EOT
        {"Version":"2012-10-17","Statement":[
          {"Sid":"DenyAssumeRoleOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
           "Resource":"arn:aws:iam::444444444444:role/zuz-*",
           "Condition":{"StringNotEqualsIfExists":{"aws:PrincipalOrgID":"o-test000000"},"BoolIfExists":{"aws:PrincipalIsAWSService":"false"}}},
          {"Sid":"DenyWebIdentityOtherThanGitHub","Effect":"Deny","Principal":"*","Action":"sts:AssumeRoleWithWebIdentity",
           "Resource":"arn:aws:iam::444444444444:role/zuz-*","Condition":{"Null":{"token.actions.githubusercontent.com:sub":"true"}}},
          {"Sid":"DenyWebIdentityOutsideRepository","Effect":"Deny","Principal":"*","Action":"sts:AssumeRoleWithWebIdentity",
           "Resource":"arn:aws:iam::444444444444:role/zuz-*","Condition":{"StringNotLikeIfExists":{"token.actions.githubusercontent.com:sub":"repo:acme/club*"}}},
          {"Sid":"DenySamlFederation","Effect":"Deny","Principal":"*","Action":"sts:AssumeRoleWithSAML","Resource":"arn:aws:iam::444444444444:role/zuz-*"}
        ]}
      EOT
    }
  }

  assert {
    condition     = local.staging_external_trust_mismatches.rendered == tolist(["github_sibling_repository"])
    error_message = "repo:acme/club* is caught admitting acme/club-fork (got: ${join(", ", local.staging_external_trust_mismatches.rendered)})"
  }
}

# The provider check dropped: one web-identity statement that applies only when GitHub's sub key is present (Null false). A token from
# another OIDC provider has no such key, so nothing refuses it.
run "broken_without_the_provider_check" {
  command = plan

  module {
    source = "./envs/shared"
  }

  override_data {
    target = data.aws_iam_policy_document.staging_external_trust
    values = {
      json = <<-EOT
        {"Version":"2012-10-17","Statement":[
          {"Sid":"DenyAssumeRoleOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
           "Resource":"arn:aws:iam::444444444444:role/zuz-*",
           "Condition":{"StringNotEqualsIfExists":{"aws:PrincipalOrgID":"o-test000000"},"BoolIfExists":{"aws:PrincipalIsAWSService":"false"}}},
          {"Sid":"DenyWebIdentityOutsideRepository","Effect":"Deny","Principal":"*","Action":"sts:AssumeRoleWithWebIdentity",
           "Resource":"arn:aws:iam::444444444444:role/zuz-*",
           "Condition":{"StringNotLikeIfExists":{"token.actions.githubusercontent.com:sub":"repo:acme/club:*"},"Null":{"token.actions.githubusercontent.com:sub":"false"}}},
          {"Sid":"DenySamlFederation","Effect":"Deny","Principal":"*","Action":"sts:AssumeRoleWithSAML","Resource":"arn:aws:iam::444444444444:role/zuz-*"}
        ]}
      EOT
    }
  }

  assert {
    condition     = local.staging_external_trust_mismatches.rendered == tolist(["other_oidc_provider"])
    error_message = "without a Deny for a missing GitHub sub key, another provider's token is caught being admitted (got: ${join(", ", local.staging_external_trust_mismatches.rendered)})"
  }
}

# An operator the evaluator does not model (ForAnyValue:...) judges no probe: every probe is a mismatch, never a silent "allowed".
run "broken_unknown_operator_fails_closed" {
  command = plan

  module {
    source = "./envs/shared"
  }

  override_data {
    target = data.aws_iam_policy_document.staging_external_trust
    values = {
      json = <<-EOT
        {"Version":"2012-10-17","Statement":[
          {"Sid":"DenyAssumeRoleOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
           "Resource":"arn:aws:iam::444444444444:role/zuz-*",
           "Condition":{"ForAnyValue:StringNotEquals":{"aws:PrincipalOrgID":"o-test000000"},"BoolIfExists":{"aws:PrincipalIsAWSService":"false"}}}
        ]}
      EOT
    }
  }

  assert {
    condition     = length(local.staging_external_trust_mismatches.rendered) == length(local.staging_external_trust_probes)
    error_message = "an unknown operator makes every probe a mismatch (got: ${join(", ", local.staging_external_trust_mismatches.rendered)})"
  }
}

# The mock's empty document (what every other envs/shared test renders) refuses nothing: each probe that must be refused is flagged.
run "broken_empty_policy_refuses_nothing" {
  command = plan

  module {
    source = "./envs/shared"
  }

  override_data {
    target = data.aws_iam_policy_document.staging_external_trust
    values = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }

  assert {
    condition = local.staging_external_trust_mismatches.rendered == tolist([
      "github_other_owner", "github_sibling_repository", "other_oidc_provider", "outside_any_organization", "outside_organization",
      "saml_federation",
    ])
    error_message = "an empty policy is caught admitting every outside principal (got: ${join(", ", local.staging_external_trust_mismatches.rendered)})"
  }
}

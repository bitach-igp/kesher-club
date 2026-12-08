# T-1271 (b), from the T-0039 review: staging's zuz-deploy (which every pull-request preview job reaches) may create a bounded zuz-*
# role, and IAM has no condition key on a trust policy's principals, so such a role could trust an account outside the organization or
# an identity provider: lasting access to staging outside GitHub. envs/shared enables resource control policies (RCPs) and attaches
# zuz-staging-external-trust to the staging member account: a Deny, on staging's role/zuz-*, of
#   - sts:AssumeRole by any principal outside the organization (aws:PrincipalOrgID), AWS service principals left alone
#     (aws:PrincipalIsAWSService), as AWS's data-perimeter example EnforceOrgIdentities does;
#   - sts:AssumeRoleWithWebIdentity and sts:AssumeRoleWithSAML outright (no staging role is federated: the GitHub OIDC roles are in
#     club-shared, staging has no OIDC provider, and zuz-deploy can create none; it may create saml-provider/zuz-*).
# Ungated: every staging role a workflow assumes is assumed by a club-shared role session, inside the organization.
#
# Two kinds of runs. The envs/shared plans assert the policy's structure exactly (statements, actions, resources, conditions) and the
# attachment. The rcp-evaluator runs (tests/rcp-evaluator, a test-only model of RCP evaluation; no root uses it) judge the rendering of
# that same structure against fixed probes, then broken versions of it, and assert exactly which probes catch each break. The model is
# our reading of IAM, so it cannot catch a misreading the policy shares; docs/setup/release.md's post-apply probe checks AWS itself.
# Not covered: RCPs bind nothing until envs/shared is applied.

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

# The organization and staging get fixed ids (prod's is prod_account_id, T-1305), so the policy names staging's account and the organization's id.
# T-1319: envs/shared's aws.ecr_replica provider (the release repositories' replica region), mocked so it never looks for real credentials.
mock_provider "aws" {
  alias = "ecr_replica"
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111", arn = "arn:aws:sts::111111111111:assumed-role/admin/test" }
  }
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:eu-west-1:111111111111:key/00000000-0000-0000-0000-000000000003" }
  }
  mock_resource "aws_ecr_repository" {
    defaults = { arn = "arn:aws:ecr:eu-west-1:111111111111:repository/zuz/api" }
  }
}

# T-1317: envs/shared's aws.vault provider (zuz-locked's region), mocked so it never looks for real credentials.
mock_provider "aws" {
  alias = "vault"
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111", arn = "arn:aws:sts::111111111111:assumed-role/admin/test" }
  }
}

override_resource {
  target = aws_organizations_organization.this
  values = { id = "o-test000000", roots = [{ id = "r-test", arn = "arn:aws:organizations::111111111111:root/o-test000000/r-test", name = "Root", policy_types = [] }] }
}

override_resource {
  target = aws_organizations_account.member["staging"]
  values = { id = "444444444444" }
}

variables {
  shared_account_id    = "111111111111"
  github_repository    = "acme/club"
  dmarc_report_address = "dmarc@zuz.test"
  root_domain          = "zuz.test"
  member_accounts = {
    staging = { name = "club-staging", email = "aws+club-staging@zuz.test" }
  }
  prod_account_id = "555555555555"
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

run "rcp_refuses_outside_principals_and_federation" {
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
      "DenyAssumeRoleOutsideOrganization", "DenyServiceAssumeRoleFromOutsideOrganization", "DenyFederation",
      ]) && alltrue([
      for s in data.aws_iam_policy_document.staging_external_trust.statement :
      s.effect == "Deny" && toset(s.resources) == toset(["arn:aws:iam::444444444444:role/zuz-*"]) &&
      s.not_actions == null && s.not_resources == null && length(s.not_principals) == 0 &&
      length(s.principals) == 1 && alltrue([for p in s.principals : p.type == "*" && toset(p.identifiers) == toset(["*"])])
    ])
    error_message = "three Deny statements, Principal *, on staging's role/zuz-* alone"
  }

  # sts:AssumeRole alone: sts:TagSession and sts:SetSourceIdentity are authorized only within an assume call, which this refuses.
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

  # T-1298: AWS's confused-deputy sample, composed from the organization's id (no literal in main.tf).
  assert {
    condition = one([
      for s in data.aws_iam_policy_document.staging_external_trust.statement : toset(s.actions) if s.sid == "DenyServiceAssumeRoleFromOutsideOrganization"
      ]) == toset(["sts:AssumeRole"]) && toset(flatten([
        for s in data.aws_iam_policy_document.staging_external_trust.statement : [
          for c in s.condition : "${c.test} ${c.variable} ${join(",", c.values)}"
        ] if s.sid == "DenyServiceAssumeRoleFromOutsideOrganization"
      ])) == toset([
      "Bool aws:PrincipalIsAWSService true",
      "Null aws:SourceAccount false",
      "StringNotEqualsIfExists aws:SourceOrgID o-test000000",
    ])
    error_message = "DenyServiceAssumeRoleFromOutsideOrganization denies a service's sts:AssumeRole carrying aws:SourceAccount and an aws:SourceOrgID other than the organization's"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.staging_external_trust.statement :
      toset(s.actions) == toset(["sts:AssumeRoleWithWebIdentity", "sts:AssumeRoleWithSAML"]) && length(s.condition) == 0
      if s.sid == "DenyFederation"
    ])
    error_message = "DenyFederation denies web identity and SAML federation outright, with no condition"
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
      aws_organizations_policy_attachment.staging_external_trust.target_id == "444444444444"
    )
    error_message = "the RCP is planned with the cut-over off too"
  }
}

# ---- the model: the rendering of the structure asserted above, then broken versions --------------------------------------------

# The JSON the AWS provider renders from the structure asserted above (ids as overridden here).
run "model_faithful_rendering" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    organization_id         = "o-test000000"
    staging_role_arn_prefix = "arn:aws:iam::444444444444:role/"
    policy_json             = <<-EOT
      {"Version":"2012-10-17","Statement":[
        {"Sid":"DenyAssumeRoleOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
         "Resource":"arn:aws:iam::444444444444:role/zuz-*",
         "Condition":{"StringNotEqualsIfExists":{"aws:PrincipalOrgID":"o-test000000"},"BoolIfExists":{"aws:PrincipalIsAWSService":"false"}}},
        {"Sid":"DenyServiceAssumeRoleFromOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
         "Resource":"arn:aws:iam::444444444444:role/zuz-*",
         "Condition":{"Bool":{"aws:PrincipalIsAWSService":"true"},"Null":{"aws:SourceAccount":"false"},"StringNotEqualsIfExists":{"aws:SourceOrgID":"o-test000000"}}},
        {"Sid":"DenyFederation","Effect":"Deny","Principal":"*","Action":["sts:AssumeRoleWithWebIdentity","sts:AssumeRoleWithSAML"],
         "Resource":"arn:aws:iam::444444444444:role/zuz-*"}
      ]}
    EOT
  }

  # Ties this rendering to the structure the envs/shared run asserts.
  assert {
    condition = jsonencode(output.statements) == jsonencode({
      DenyAssumeRoleOutsideOrganization = {
        deny       = true, everyone = true, actions = ["sts:assumerole"], resources = ["arn:aws:iam::444444444444:role/zuz-*"]
        conditions = ["BoolIfExists aws:PrincipalIsAWSService false", "StringNotEqualsIfExists aws:PrincipalOrgID o-test000000"]
      }
      DenyServiceAssumeRoleFromOutsideOrganization = {
        deny       = true, everyone = true, actions = ["sts:assumerole"], resources = ["arn:aws:iam::444444444444:role/zuz-*"]
        conditions = ["Bool aws:PrincipalIsAWSService true", "Null aws:SourceAccount false", "StringNotEqualsIfExists aws:SourceOrgID o-test000000"]
      }
      DenyFederation = {
        deny      = true, everyone = true, actions = ["sts:assumerolewithsaml", "sts:assumerolewithwebidentity"]
        resources = ["arn:aws:iam::444444444444:role/zuz-*"], conditions = []
      }
    })
    error_message = "the rendering is the asserted structure"
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "every probe gets its expected verdict (wrong: ${join(", ", output.mismatches)})"
  }

  assert {
    condition = output.verdicts == {
      outside_organization     = true
      outside_any_organization = true
      organization_principal   = false
      aws_service              = false
      github_web_identity      = true
      other_web_identity       = true
      saml_federation          = true
    }
    error_message = "outside principals and every federated identity are refused; the organization's roles and AWS services are not"
  }
}

# The AWS service exemption dropped: services could no longer assume the roles they run as (ECS tasks, RDS monitoring, Backup).
run "model_broken_without_the_service_exemption" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    organization_id         = "o-test000000"
    staging_role_arn_prefix = "arn:aws:iam::444444444444:role/"
    policy_json             = <<-EOT
      {"Version":"2012-10-17","Statement":[
        {"Sid":"DenyAssumeRoleOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
         "Resource":"arn:aws:iam::444444444444:role/zuz-*","Condition":{"StringNotEqualsIfExists":{"aws:PrincipalOrgID":"o-test000000"}}},
        {"Sid":"DenyFederation","Effect":"Deny","Principal":"*","Action":["sts:AssumeRoleWithWebIdentity","sts:AssumeRoleWithSAML"],
         "Resource":"arn:aws:iam::444444444444:role/zuz-*"}
      ]}
    EOT
  }

  assert {
    condition     = output.mismatches == tolist(["aws_service"])
    error_message = "without BoolIfExists aws:PrincipalIsAWSService the service probe is refused (got: ${join(", ", output.mismatches)})"
  }
}

# The organization condition inverted (StringEqualsIfExists): the organization's own roles refused, outside accounts admitted.
run "model_broken_organization_condition_inverted" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    organization_id         = "o-test000000"
    staging_role_arn_prefix = "arn:aws:iam::444444444444:role/"
    policy_json             = <<-EOT
      {"Version":"2012-10-17","Statement":[
        {"Sid":"DenyAssumeRoleOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
         "Resource":"arn:aws:iam::444444444444:role/zuz-*",
         "Condition":{"StringEqualsIfExists":{"aws:PrincipalOrgID":"o-test000000"},"BoolIfExists":{"aws:PrincipalIsAWSService":"false"}}},
        {"Sid":"DenyFederation","Effect":"Deny","Principal":"*","Action":["sts:AssumeRoleWithWebIdentity","sts:AssumeRoleWithSAML"],
         "Resource":"arn:aws:iam::444444444444:role/zuz-*"}
      ]}
    EOT
  }

  assert {
    condition     = output.mismatches == tolist(["organization_principal", "outside_organization"])
    error_message = "the inverted condition is caught on both sides (got: ${join(", ", output.mismatches)})"
  }
}

# Web identity dropped from DenyFederation: a role trusting any OIDC provider, GitHub included, would be reachable.
run "model_broken_without_the_web_identity_deny" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    organization_id         = "o-test000000"
    staging_role_arn_prefix = "arn:aws:iam::444444444444:role/"
    policy_json             = <<-EOT
      {"Version":"2012-10-17","Statement":[
        {"Sid":"DenyAssumeRoleOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
         "Resource":"arn:aws:iam::444444444444:role/zuz-*",
         "Condition":{"StringNotEqualsIfExists":{"aws:PrincipalOrgID":"o-test000000"},"BoolIfExists":{"aws:PrincipalIsAWSService":"false"}}},
        {"Sid":"DenyFederation","Effect":"Deny","Principal":"*","Action":"sts:AssumeRoleWithSAML","Resource":"arn:aws:iam::444444444444:role/zuz-*"}
      ]}
    EOT
  }

  assert {
    condition     = output.mismatches == tolist(["github_web_identity", "other_web_identity"])
    error_message = "without the web-identity Deny both web identities are caught being admitted (got: ${join(", ", output.mismatches)})"
  }
}

# The organization statement narrowed to zuz-deploy: a new bounded role (zuz-x-probe) trusting an outside account is reachable.
run "model_broken_resource_narrowed" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    organization_id         = "o-test000000"
    staging_role_arn_prefix = "arn:aws:iam::444444444444:role/"
    policy_json             = <<-EOT
      {"Version":"2012-10-17","Statement":[
        {"Sid":"DenyAssumeRoleOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
         "Resource":"arn:aws:iam::444444444444:role/zuz-deploy",
         "Condition":{"StringNotEqualsIfExists":{"aws:PrincipalOrgID":"o-test000000"},"BoolIfExists":{"aws:PrincipalIsAWSService":"false"}}},
        {"Sid":"DenyFederation","Effect":"Deny","Principal":"*","Action":["sts:AssumeRoleWithWebIdentity","sts:AssumeRoleWithSAML"],
         "Resource":"arn:aws:iam::444444444444:role/zuz-*"}
      ]}
    EOT
  }

  assert {
    condition     = output.mismatches == tolist(["outside_organization"])
    error_message = "role/zuz-deploy alone is caught admitting an outside principal to another zuz-* role (got: ${join(", ", output.mismatches)})"
  }
}

# An operator the model does not know (ForAnyValue:...) judges no probe: every probe is a mismatch, never a silent "allowed".
run "model_broken_unknown_operator_fails_closed" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    organization_id         = "o-test000000"
    staging_role_arn_prefix = "arn:aws:iam::444444444444:role/"
    policy_json             = <<-EOT
      {"Version":"2012-10-17","Statement":[
        {"Sid":"DenyAssumeRoleOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
         "Resource":"arn:aws:iam::444444444444:role/zuz-*",
         "Condition":{"ForAnyValue:StringNotEquals":{"aws:PrincipalOrgID":"o-test000000"},"BoolIfExists":{"aws:PrincipalIsAWSService":"false"}}}
      ]}
    EOT
  }

  assert {
    condition     = length(output.mismatches) == output.probe_count
    error_message = "an unknown operator makes every probe a mismatch (got: ${join(", ", output.mismatches)})"
  }
}

# An empty document refuses nothing: each probe that must be refused is flagged.
run "model_broken_empty_policy_refuses_nothing" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    organization_id         = "o-test000000"
    staging_role_arn_prefix = "arn:aws:iam::444444444444:role/"
    policy_json             = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
  }

  assert {
    condition = output.mismatches == tolist([
      "github_web_identity", "other_web_identity", "outside_any_organization", "outside_organization", "saml_federation",
    ])
    error_message = "an empty policy is caught admitting every outside principal (got: ${join(", ", output.mismatches)})"
  }
}

# T-1298: the service statement against probes of its own. Both runs share the probes; only the policy differs.
# The size check: AWS caps an RCP at 5,120 characters, and the rendered policy (whitespace included) must stay well inside it.
run "model_service_confused_deputy" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    organization_id         = "o-test000000"
    staging_role_arn_prefix = "arn:aws:iam::444444444444:role/"
    policy_json             = <<-EOT
      {"Version":"2012-10-17","Statement":[
        {"Sid":"DenyAssumeRoleOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
         "Resource":"arn:aws:iam::444444444444:role/zuz-*",
         "Condition":{"StringNotEqualsIfExists":{"aws:PrincipalOrgID":"o-test000000"},"BoolIfExists":{"aws:PrincipalIsAWSService":"false"}}},
        {"Sid":"DenyServiceAssumeRoleFromOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
         "Resource":"arn:aws:iam::444444444444:role/zuz-*",
         "Condition":{"Bool":{"aws:PrincipalIsAWSService":"true"},"Null":{"aws:SourceAccount":"false"},"StringNotEqualsIfExists":{"aws:SourceOrgID":"o-test000000"}}}
      ]}
    EOT
    probes = {
      service_in_organization = {
        action  = "sts:AssumeRole", resource = "arn:aws:iam::444444444444:role/zuz-staging-api-task", denied = false
        context = { "aws:PrincipalIsAWSService" = "true", "aws:SourceAccount" = "444444444444", "aws:SourceOrgID" = "o-test000000" }
      }
      service_foreign_org = {
        action  = "sts:AssumeRole", resource = "arn:aws:iam::444444444444:role/zuz-staging-api-task", denied = true
        context = { "aws:PrincipalIsAWSService" = "true", "aws:SourceAccount" = "999999999999", "aws:SourceOrgID" = "o-outside00000" }
      }
      service_foreign_account_no_org = {
        action  = "sts:AssumeRole", resource = "arn:aws:iam::444444444444:role/zuz-staging-api-task", denied = true
        context = { "aws:PrincipalIsAWSService" = "true", "aws:SourceAccount" = "999999999999" }
      }
      service_without_source_account = {
        action  = "sts:AssumeRole", resource = "arn:aws:iam::444444444444:role/zuz-deploy-record", denied = false
        context = { "aws:PrincipalIsAWSService" = "true" }
      }
      service_foreign_org_only = {
        action  = "sts:AssumeRole", resource = "arn:aws:iam::444444444444:role/zuz-staging-api-task", denied = false
        context = { "aws:PrincipalIsAWSService" = "true", "aws:SourceOrgID" = "o-outside00000" }
      }
      organization_principal = {
        action  = "sts:AssumeRole", resource = "arn:aws:iam::444444444444:role/zuz-deploy-record", denied = false
        context = { "aws:PrincipalIsAWSService" = "false", "aws:PrincipalOrgID" = "o-test000000", "aws:SourceOrgID" = "o-outside00000", "aws:SourceAccount" = "999999999999" }
      }
      # zuz-break-glass is in prod, not staging: role/zuz-* here names staging's account alone.
      break_glass_is_not_a_staging_role = {
        action  = "sts:AssumeRole", resource = "arn:aws:iam::555555555555:role/zuz-break-glass", denied = false
        context = { "aws:PrincipalIsAWSService" = "true", "aws:SourceAccount" = "999999999999", "aws:SourceOrgID" = "o-outside00000" }
      }
    }
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "every service probe gets its expected verdict (wrong: ${join(", ", output.mismatches)})"
  }

  assert {
    condition     = length(var.policy_json) < 5120
    error_message = "the policy stays within AWS's RCP size limit"
  }
}

# The Null key dropped: a service that sends no aws:SourceAccount (every integration that does not set it) is refused too.
run "model_broken_without_the_null_key" {
  command = plan

  module {
    source = "./tests/rcp-evaluator"
  }

  variables {
    organization_id         = "o-test000000"
    staging_role_arn_prefix = "arn:aws:iam::444444444444:role/"
    policy_json             = <<-EOT
      {"Version":"2012-10-17","Statement":[
        {"Sid":"DenyServiceAssumeRoleFromOutsideOrganization","Effect":"Deny","Principal":"*","Action":"sts:AssumeRole",
         "Resource":"arn:aws:iam::444444444444:role/zuz-*",
         "Condition":{"Bool":{"aws:PrincipalIsAWSService":"true"},"StringNotEqualsIfExists":{"aws:SourceOrgID":"o-test000000"}}}
      ]}
    EOT
    probes = {
      service_without_source_account = {
        action  = "sts:AssumeRole", resource = "arn:aws:iam::444444444444:role/zuz-staging-api-task", denied = false
        context = { "aws:PrincipalIsAWSService" = "true" }
      }
      service_foreign_org = {
        action  = "sts:AssumeRole", resource = "arn:aws:iam::444444444444:role/zuz-staging-api-task", denied = true
        context = { "aws:PrincipalIsAWSService" = "true", "aws:SourceAccount" = "999999999999", "aws:SourceOrgID" = "o-outside00000" }
      }
    }
  }

  assert {
    condition     = output.mismatches == tolist(["service_without_source_account"])
    error_message = "without the Null key a service with no aws:SourceAccount is refused (got: ${join(", ", output.mismatches)})"
  }
}

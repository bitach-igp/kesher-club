# Checks for envs/prod-access (T-1311): the role the first envs/prod apply assumes in the invited prod account. One role named
# OrganizationAccountAccessRole with AdministratorAccess, sessions of one hour at most, trusting club-shared's account root narrowed by
# ArnLike on aws:PrincipalArn to anchored Identity Center permission-set patterns and by a prod-access-* session name (T-1297's shape,
# no MFA key: Identity Center sessions never carry it). Mock providers only: nothing reaches AWS.

mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::111111111111:role/OrganizationAccountAccessRole" }
  }
}

variables {
  prod_account_id            = "111111111111"
  shared_account_id          = "222222222222"
  admin_permission_set_names = ["ZuzAdmin", "ZuzOwner"]
}

run "one_role_with_administrator_access_and_a_composed_trust" {
  command = plan

  module {
    source = "./envs/prod-access"
  }

  assert {
    condition     = aws_iam_role.access.name == "OrganizationAccountAccessRole" && aws_iam_role.access.max_session_duration <= 3600
    error_message = "one role named exactly OrganizationAccountAccessRole, sessions of one hour at most"
  }

  assert {
    condition     = aws_iam_role_policy_attachment.administrator.policy_arn == "arn:aws:iam::aws:policy/AdministratorAccess" && aws_iam_role_policy_attachment.administrator.role == "OrganizationAccountAccessRole"
    error_message = "AdministratorAccess is attached to the role"
  }

  assert {
    condition     = length(data.aws_iam_policy_document.trust.statement) == 1 && coalesce(one(data.aws_iam_policy_document.trust.statement).effect, "Allow") == "Allow" && toset(one(data.aws_iam_policy_document.trust.statement).actions) == toset(["sts:AssumeRole"])
    error_message = "the trust is one Allow of sts:AssumeRole"
  }

  # The principal is the root alone; a trust naming the SSO role ARNs as principals fails this (a recreated permission-set role has a new suffix).
  assert {
    condition     = length(one(data.aws_iam_policy_document.trust.statement).principals) == 1 && one(one(data.aws_iam_policy_document.trust.statement).principals).type == "AWS" && one(one(data.aws_iam_policy_document.trust.statement).principals).identifiers == toset(["arn:aws:iam::222222222222:root"])
    error_message = "the Principal is club-shared's account root alone, composed from shared_account_id"
  }

  assert {
    condition     = toset([for c in one(data.aws_iam_policy_document.trust.statement).condition : c.variable]) == toset(["aws:PrincipalArn", "sts:RoleSessionName"])
    error_message = "no aws:MultiFactorAuthPresent (an Identity Center session never carries it): conditions on the principal ARN and the session name alone"
  }

  assert {
    condition = (
      one([for c in one(data.aws_iam_policy_document.trust.statement).condition : c if c.variable == "aws:PrincipalArn"]).test == "ArnLike" &&
      toset(one([for c in one(data.aws_iam_policy_document.trust.statement).condition : c if c.variable == "aws:PrincipalArn"]).values) == toset([
        "arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/*AWSReservedSSO_ZuzAdmin_????????????????",
        "arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/*AWSReservedSSO_ZuzOwner_????????????????",
      ])
    )
    error_message = "aws:PrincipalArn is ArnLike on one anchored pattern per permission-set name"
  }

  assert {
    condition     = one([for c in one(data.aws_iam_policy_document.trust.statement).condition : c if c.variable == "sts:RoleSessionName"]).test == "StringLike" && toset(one([for c in one(data.aws_iam_policy_document.trust.statement).condition : c if c.variable == "sts:RoleSessionName"]).values) == toset(["prod-access-*"])
    error_message = "the session name must match prod-access-*"
  }

  assert {
    condition     = aws_iam_role.access.name != "" && !can(regex("[0-9]{12}", join("\n", [for f in fileset("envs/prod-access", "*.tf") : file("envs/prod-access/${f}")])))
    error_message = "no literal account id in any .tf of the root: compose from the variables"
  }
}

run "extra_role_arns_join_the_patterns" {
  command = plan

  module {
    source = "./envs/prod-access"
  }

  variables {
    admin_role_arns = ["arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/eu-west-1/AWSReservedSSO_Other_*"]
  }

  assert {
    condition     = contains(one([for c in one(data.aws_iam_policy_document.trust.statement).condition : c if c.variable == "aws:PrincipalArn"]).values, "arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/eu-west-1/AWSReservedSSO_Other_*") && length(one(data.aws_iam_policy_document.trust.statement).principals) == 1
    error_message = "an admin_role_arns entry is a pattern in the condition, never a principal"
  }
}

run "role_arn_in_the_prod_account_is_refused" {
  command = plan

  module {
    source = "./envs/prod-access"
  }

  variables {
    admin_role_arns = ["arn:aws:iam::111111111111:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_ZuzAdmin_0123456789abcdef"]
  }

  expect_failures = [terraform_data.role_arns_not_in_prod, terraform_data.role_arns_are_sso_roles]
}

run "star_role_arn_is_refused" {
  command = plan

  module {
    source = "./envs/prod-access"
  }

  variables {
    admin_role_arns = ["*"]
  }

  expect_failures = [terraform_data.role_arns_are_sso_roles]
}

run "non_role_arn_is_refused" {
  command = plan

  module {
    source = "./envs/prod-access"
  }

  variables {
    admin_role_arns = ["arn:aws:iam::222222222222:user/alice"]
  }

  expect_failures = [terraform_data.role_arns_are_sso_roles]
}

run "star_in_a_permission_set_name_is_refused" {
  command = plan

  module {
    source = "./envs/prod-access"
  }

  variables {
    admin_permission_set_names = ["Zuz*"]
  }

  expect_failures = [var.admin_permission_set_names]
}

run "slash_in_a_permission_set_name_is_refused" {
  command = plan

  module {
    source = "./envs/prod-access"
  }

  variables {
    admin_permission_set_names = ["Zuz/Admin"]
  }

  expect_failures = [var.admin_permission_set_names]
}

run "underscore_in_a_permission_set_name_is_refused" {
  command = plan

  module {
    source = "./envs/prod-access"
  }

  variables {
    admin_permission_set_names = ["Zuz_Admin"]
  }

  expect_failures = [var.admin_permission_set_names]
}

run "both_lists_empty_is_refused" {
  command = plan

  module {
    source = "./envs/prod-access"
  }

  variables {
    admin_permission_set_names = []
    admin_role_arns            = []
  }

  expect_failures = [terraform_data.someone_may_assume]
}

run "prod_equal_to_shared_is_refused" {
  command = plan

  module {
    source = "./envs/prod-access"
  }

  variables {
    prod_account_id = "222222222222"
  }

  expect_failures = [terraform_data.accounts_differ]
}

run "prod_assume_role_name_no_longer_says_organizations_created" {
  command = plan

  module {
    source = "./envs/prod-access"
  }

  assert {
    condition     = var.region != "" && !can(regex("Organizations-created", file("envs/prod/variables.tf")))
    error_message = "envs/prod's assume_role_name description says the role comes from envs/prod-access, not that Organizations created it"
  }
}

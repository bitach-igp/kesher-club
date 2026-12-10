# T-1314, option D (owner decision 2026-12-10): prod's permission boundary, the IAM half. Every zuz-* role envs/prod creates, other
# than zuz-deploy and zuz-break-glass, carries zuz-prod-boundary: Allow * (a ceiling that grants nothing) minus every IAM write and
# minus passing or assuming the two guarded roles, the equivalents of staging's DenyIamWrites and DenyDeployRoles (T-0039). The legacy,
# tag and send fences are NOT in the boundary yet (a boundary is one managed policy of at most 6,144 characters, and the fences would
# also refuse AWS Backup's own work): the follow-up card in specs/tasks/T-1314.md designs that. zuz-deploy gets the matching denies in a
# small managed policy of its own (zuz-prod-boundary-guard; its inline policies have no room): no zuz-* role may be created, or have
# its policies or boundary changed, unless it carries zuz-prod-boundary, no boundary may be removed, and neither policy may change.
# Providers are mocked, so nothing reaches AWS. The fence evaluator judges the guard policy's rendering against fixed probes.
# Not covered: that AWS accepts iam:CreateRole under these statements (the operator's post-apply check does).

mock_provider "aws" {
  mock_resource "aws_acm_certificate" {
    defaults = { arn = "arn:aws:acm:il-central-1:333333333333:certificate/00000000-0000-0000-0000-000000000000" }
  }
  mock_resource "aws_acm_certificate_validation" {
    defaults = { certificate_arn = "arn:aws:acm:il-central-1:333333333333:certificate/00000000-0000-0000-0000-000000000000" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "333333333333" }
  }
}

mock_provider "aws" {
  alias = "dr"
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "333333333333" }
  }
}

mock_provider "aws" {
  alias = "ses"
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "333333333333" }
  }
}

# T-1307: the roots' aws.edge provider (CloudFront, us-east-1), mocked so it never looks for real credentials.
mock_provider "aws" {
  alias = "edge"
  mock_data "aws_region" { defaults = { name = "us-east-1" } }
}

mock_provider "aws" {
  alias = "dns"
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "333333333333" }
  }
}

# infra/preview creates the PR's database with a null_resource; its provisioners do not run in a plan.


# A real apply knows the boundary's ARN; the mock is given the one AWS would return, so the plans below can compare it.
override_resource {
  target = aws_iam_policy.deploy_boundary
  values = { arn = "arn:aws:iam::333333333333:policy/zuz-prod-boundary" }
}

override_resource {
  target = aws_iam_policy.deploy_boundary_guard
  values = { arn = "arn:aws:iam::333333333333:policy/zuz-prod-boundary-guard" }
}

variables {
  guard_probes = {
    create_role_unbounded                 = { action = "iam:CreateRole", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true }
    create_role_other_boundary            = { action = "iam:CreateRole", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-other"] } }
    create_role_bounded_allowed           = { action = "iam:CreateRole", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = false, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-boundary"] } }
    put_role_policy_unbounded             = { action = "iam:PutRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true }
    put_role_policy_other_boundary        = { action = "iam:PutRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-other"] } }
    put_role_policy_bounded_allowed       = { action = "iam:PutRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = false, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-boundary"] } }
    attach_role_policy_unbounded          = { action = "iam:AttachRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true }
    attach_role_policy_bounded_allowed    = { action = "iam:AttachRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = false, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-boundary"] } }
    detach_role_policy_unbounded          = { action = "iam:DetachRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true }
    delete_role_policy_unbounded          = { action = "iam:DeleteRolePolicy", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true }
    put_boundary_other_boundary           = { action = "iam:PutRolePermissionsBoundary", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-other"] } }
    put_boundary_bounded_allowed          = { action = "iam:PutRolePermissionsBoundary", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = false, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-boundary"] } }
    delete_boundary_of_bounded_role       = { action = "iam:DeleteRolePermissionsBoundary", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true, context = { "iam:PermissionsBoundary" = ["arn:aws:iam::333333333333:policy/zuz-prod-boundary"] } }
    delete_boundary_of_role_without_one   = { action = "iam:DeleteRolePermissionsBoundary", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = true }
    create_role_outside_zuz_not_judged    = { action = "iam:CreateRole", resource = "arn:aws:iam::333333333333:role/OrganizationAccountAccessRole", denied = false }
    create_role_service_linked_not_judged = { action = "iam:CreateServiceLinkedRole", resource = "arn:aws:iam::333333333333:role/aws-service-role/ecs.amazonaws.com/AWSServiceRoleForECS", denied = false }
    get_role_stays_open                   = { action = "iam:GetRole", resource = "arn:aws:iam::333333333333:role/zuz-api-task", denied = false }
    policy_boundary_new_version           = { action = "iam:CreatePolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-boundary", denied = true }
    policy_boundary_set_default           = { action = "iam:SetDefaultPolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-boundary", denied = true }
    policy_boundary_delete                = { action = "iam:DeletePolicy", resource = "arn:aws:iam::333333333333:policy/zuz-prod-boundary", denied = true }
    policy_boundary_delete_version        = { action = "iam:DeletePolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-boundary", denied = true }
    policy_guard_new_version              = { action = "iam:CreatePolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-boundary-guard", denied = true }
    policy_guard_delete                   = { action = "iam:DeletePolicy", resource = "arn:aws:iam::333333333333:policy/zuz-prod-boundary-guard", denied = true }
    policy_boundary_read_stays_open       = { action = "iam:GetPolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-boundary", denied = false }
    policy_other_new_version_not_judged   = { action = "iam:CreatePolicyVersion", resource = "arn:aws:iam::333333333333:policy/zuz-prod-tag-fence", denied = false }
  }
  account_id                 = "333333333333"
  shared_account_id          = "222222222222"
  hosted_zone_id             = "Z0000000000000000000"
  ecr_registry               = "222222222222.dkr.ecr.eu-west-1.amazonaws.com"
  image_tag                  = "abc1234"
  image_digests              = { api = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", worker = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", admin = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", console = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd", migrate = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" }
  locked_backup_vault_arn    = "arn:aws:backup:eu-central-1:222222222222:backup-vault:zuz-locked"
  temporal_address           = "temporal.zuz.internal:7233"
  temporal_namespace         = "zuz"
  webhook_provider_cidrs     = ["198.51.100.0/24"]
  admin_oidc_issuer          = "https://identitycenter.example/oidc"
  admin_oidc_client_id       = "zuz-admin"
  admin_oidc_jwks_url        = "https://identitycenter.example/oidc/keys"
  pager_endpoint             = "https://events.pager.example/integration/test/enqueue"
  markets                    = ["il", "us"]
  break_glass_principal_arns = ["arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_ZuzAdmin_0123456789abcdef"]
}

run "prod_certificate_database_group_and_boundary_policies" {
  command = apply

  module {
    source = "./envs/prod"
  }

  plan_options {
    target = [aws_acm_certificate.this, module.rds.aws_security_group.this, aws_iam_policy.deploy_boundary, aws_iam_policy.deploy_boundary_guard]
  }
}

# ---- the boundary -----------------------------------------------------------------------------------------------------------

run "the_boundary_is_a_ceiling_with_two_denies" {
  command = plan

  module {
    source = "./envs/prod"
  }

  assert {
    condition     = aws_iam_policy.deploy_boundary.name == "zuz-prod-boundary" && aws_iam_policy.deploy_boundary.policy == data.aws_iam_policy_document.deploy_boundary.json
    error_message = "the boundary is the managed policy zuz-prod-boundary, carrying the document asserted below"
  }

  assert {
    condition     = output.deploy_boundary_arn == "arn:aws:iam::333333333333:policy/zuz-prod-boundary" && output.deploy_boundary_arn == aws_iam_policy.deploy_boundary.arn
    error_message = "deploy_boundary_arn is the boundary's ARN"
  }

  assert {
    condition = length([for s in data.aws_iam_policy_document.deploy_boundary.statement : s if s.effect == "Allow"]) == 1 && alltrue([
      for s in data.aws_iam_policy_document.deploy_boundary.statement :
      toset(s.actions) == toset(["*"]) && toset(s.resources) == toset(["*"]) && length(s.condition) == 0 && s.not_actions == null && s.not_resources == null
      if s.effect == "Allow"
    ])
    error_message = "the boundary has exactly one Allow, of * on * without a condition: a ceiling that grants nothing by itself"
  }

  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.deploy_boundary.statement : contains(["Allow", "Deny"], s.effect) && length(s.condition) == 0
    ]) && toset([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.sid]) == toset(["Ceiling", "DenyIamWrites", "DenyDeployRoles"])
    error_message = "the boundary holds Ceiling, DenyIamWrites and DenyDeployRoles, all unconditional, and no fence statement (those come with the follow-up card)"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_boundary.statement : s if s.sid == "DenyIamWrites"
      ]).effect == "Deny" && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary.statement : s.actions if s.sid == "DenyIamWrites"
      ])) == toset([
      "iam:Create*", "iam:Delete*", "iam:Put*", "iam:Attach*", "iam:Detach*", "iam:Update*", "iam:Add*", "iam:Remove*", "iam:Set*",
      "iam:Tag*", "iam:Untag*", "iam:Upload*", "iam:Change*", "iam:Reset*", "iam:Enable*", "iam:Deactivate*", "iam:Resync*",
      ]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary.statement : s.resources if s.sid == "DenyIamWrites"
    ])) == toset(["*"])
    error_message = "a bounded role may make no IAM write anywhere, so it cannot widen itself or another role"
  }

  assert {
    condition = alltrue([
      for a in ["iam:PassRole", "iam:GetRole", "iam:ListRoles", "iam:GetPolicy", "iam:SimulatePrincipalPolicy"] : alltrue([
        for p in one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.actions if s.sid == "DenyIamWrites"]) :
        !can(regex("^${replace(p, "*", ".*")}$", a))
      ])
    ])
    error_message = "the IAM write deny leaves iam:PassRole and IAM reads alone (the backup role's restore policy passes roles)"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_boundary.statement : s if s.sid == "DenyDeployRoles"
      ]).effect == "Deny" && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary.statement : s.actions if s.sid == "DenyDeployRoles"
        ])) == toset(["iam:PassRole", "sts:AssumeRole", "sts:TagSession"]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary.statement : s.resources if s.sid == "DenyDeployRoles"
    ])) == toset(["arn:aws:iam::333333333333:role/zuz-deploy", "arn:aws:iam::333333333333:role/zuz-break-glass"])
    error_message = "a bounded role may neither pass nor assume zuz-deploy or zuz-break-glass"
  }

  # guard.sh's guarded_roles=(...) is the one list of the two names (as T-1326's test uses it).
  assert {
    condition = toset(one([for s in data.aws_iam_policy_document.deploy_boundary.statement : s.resources if s.sid == "DenyDeployRoles"])) == toset([
      for n in split(" ", regex("guarded_roles=\\(([^)]*)\\)", file("modules/prod-pipeline/scripts/guard.sh"))[0]) : "arn:aws:iam::333333333333:role/${n}"
    ])
    error_message = "the boundary's DenyDeployRoles names exactly guard.sh's two guarded roles"
  }

  # IAM counts a managed policy's characters without white space; this is the document the plan renders, statement by statement.
  assert {
    condition = length(replace(jsonencode({
      Version = "2012-10-17"
      Statement = [for s in data.aws_iam_policy_document.deploy_boundary.statement : {
        Sid = s.sid, Effect = s.effect, Action = tolist(s.actions), Resource = tolist(s.resources)
      }]
    }), "/\\s/", "")) <= 1000
    error_message = "zuz-prod-boundary is about 600 characters (the limit is 6,144); it must stay at 1,000 or fewer"
  }
}

# ---- every role carries it ---------------------------------------------------------------------------------------------------

run "every_prod_role_but_the_guarded_two_is_bounded" {
  command = plan

  module {
    source = "./envs/prod"
  }

  assert {
    condition = alltrue(flatten([
      for m in concat(
        [module.network, module.rds, module.migrate, module.admin, module.console],
        values(module.api), values(module.jit), values(module.worker),
      ) : [for b in values(m.iam_role_permissions_boundaries) : b == aws_iam_policy.deploy_boundary.arn]
    ]))
    error_message = "every module role (ecs-service execution and task, migrate execution, flow logs, RDS monitoring) carries zuz-prod-boundary"
  }

  assert {
    condition = length(flatten([
      for m in concat(
        [module.network, module.rds, module.migrate, module.admin, module.console],
        values(module.api), values(module.jit), values(module.worker),
      ) : keys(m.iam_role_permissions_boundaries)
    ])) == 3 + 2 * 2 + 3 * 2 * 2
    error_message = "the assertion covers every module role: flow, monitoring, migrate execution, and two per service (two markets)"
  }

  assert {
    condition     = aws_iam_role.backup.name == "zuz-prod-backup" && aws_iam_role.backup.permissions_boundary == aws_iam_policy.deploy_boundary.arn
    error_message = "the backup role carries the boundary (it passes roles and restores; it makes no IAM write and assumes neither guarded role)"
  }

  assert {
    condition     = aws_iam_role.deploy.permissions_boundary == null && aws_iam_role.break_glass[0].permissions_boundary == null && aws_iam_role.break_glass[0].name == "zuz-break-glass"
    error_message = "zuz-deploy and zuz-break-glass carry no boundary: the explicit denies guard them, an operator changes them, and break-glass is administration by design (T-1297)"
  }

  # A role added to this root without a decision about the boundary would be unbounded: the root creates exactly these three of its own.
  assert {
    condition     = aws_iam_role.deploy.name == "zuz-deploy" && length(regexall("(?m)^resource \"aws_iam_role\" \"", file("envs/prod/main.tf"))) == 3 && length(regexall("(?m)^resource \"aws_iam_role\" \"(backup|deploy|break_glass)\" ", file("envs/prod/main.tf"))) == 3
    error_message = "envs/prod/main.tf creates exactly three roles itself (backup, deploy, break_glass); a new one needs a boundary decision here"
  }

  # Every call of a module that creates roles names the boundary (a call without it fails here, whatever the module's default).
  assert {
    condition = aws_iam_role.deploy.name == "zuz-deploy" && alltrue([
      for name in ["network", "rds", "migrate", "api", "jit", "worker", "admin", "console"] :
      length(regexall("(?s)\nmodule \"${name}\" \\{[^\n]*\n(?:(?:  [^\n]*)?\n)*?  permissions_boundary_arn\\s+= aws_iam_policy.deploy_boundary.arn", file("envs/prod/main.tf"))) == 1
    ])
    error_message = "every module call that creates roles (network, rds, migrate, api, jit, worker, admin, console) sets permissions_boundary_arn = aws_iam_policy.deploy_boundary.arn"
  }
}

# ---- zuz-deploy ---------------------------------------------------------------------------------------------------------------

run "zuz_deploy_cannot_create_an_unbounded_role_or_change_the_boundary" {
  command = plan

  module {
    source = "./envs/prod"
  }

  assert {
    condition     = aws_iam_policy.deploy_boundary_guard.name == "zuz-prod-boundary-guard" && aws_iam_policy.deploy_boundary_guard.policy == data.aws_iam_policy_document.deploy_boundary_guard.json && aws_iam_role_policy_attachment.deploy_boundary_guard.role == "zuz-deploy" && aws_iam_role_policy_attachment.deploy_boundary_guard.policy_arn == aws_iam_policy.deploy_boundary_guard.arn
    error_message = "zuz-deploy carries the managed policy zuz-prod-boundary-guard"
  }

  assert {
    condition = toset([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.sid]) == toset([
      "DenyUnboundedRoles", "DenyBoundaryRemoval", "DenyBoundaryPolicies", "ReadBoundaryPolicies",
    ])
    error_message = "the guard policy holds exactly DenyUnboundedRoles, DenyBoundaryRemoval, DenyBoundaryPolicies and ReadBoundaryPolicies"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s if s.sid == "DenyUnboundedRoles"
      ]).effect == "Deny" && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.actions if s.sid == "DenyUnboundedRoles"
      ])) == toset([
      "iam:CreateRole", "iam:PutRolePolicy", "iam:DeleteRolePolicy", "iam:AttachRolePolicy", "iam:DetachRolePolicy", "iam:PutRolePermissionsBoundary",
      ]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.resources if s.sid == "DenyUnboundedRoles"
    ])) == toset(["arn:aws:iam::333333333333:role/zuz-*"])
    error_message = "DenyUnboundedRoles covers creating a zuz-* role, changing its policies and setting its boundary"
  }

  assert {
    condition = length(one([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.condition if s.sid == "DenyUnboundedRoles"])) == 1 && alltrue([
      for c in one([for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.condition if s.sid == "DenyUnboundedRoles"]) :
      c.test == "StringNotEquals" && c.variable == "iam:PermissionsBoundary" && toset(c.values) == toset([aws_iam_policy.deploy_boundary.arn])
    ])
    error_message = "DenyUnboundedRoles applies unless iam:PermissionsBoundary is exactly zuz-prod-boundary (a role without one lacks the key, so it applies)"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s if s.sid == "DenyBoundaryRemoval"
      ]).effect == "Deny" && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.actions if s.sid == "DenyBoundaryRemoval"
        ])) == toset(["iam:DeleteRolePermissionsBoundary"]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.resources if s.sid == "DenyBoundaryRemoval"
        ])) == toset(["arn:aws:iam::333333333333:role/zuz-*"]) && length(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.condition if s.sid == "DenyBoundaryRemoval"
    ])) == 0
    error_message = "DenyBoundaryRemoval: no zuz-* role may lose its boundary"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s if s.sid == "DenyBoundaryPolicies"
      ]).effect == "Deny" && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.actions if s.sid == "DenyBoundaryPolicies"
      ])) == toset([
      "iam:CreatePolicyVersion", "iam:DeletePolicy", "iam:DeletePolicyVersion", "iam:SetDefaultPolicyVersion", "iam:TagPolicy", "iam:UntagPolicy",
      ]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.resources if s.sid == "DenyBoundaryPolicies"
    ])) == toset(["arn:aws:iam::333333333333:policy/zuz-prod-boundary", "arn:aws:iam::333333333333:policy/zuz-prod-boundary-guard"])
    error_message = "DenyBoundaryPolicies: zuz-deploy may not change or delete the boundary or this guard policy"
  }

  assert {
    condition = one([
      for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s if s.sid == "ReadBoundaryPolicies"
      ]).effect == "Allow" && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.actions if s.sid == "ReadBoundaryPolicies"
        ])) == toset(["iam:GetPolicy", "iam:GetPolicyVersion", "iam:ListPolicyVersions", "iam:ListPolicyTags"]) && toset(one([
        for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : s.resources if s.sid == "ReadBoundaryPolicies"
    ])) == toset(["arn:aws:iam::333333333333:policy/zuz-prod-boundary", "arn:aws:iam::333333333333:policy/zuz-prod-boundary-guard"])
    error_message = "ReadBoundaryPolicies lets the refresh read the two policies, and only them; it is the only Allow"
  }

  # The guard policy's size, white space not counted (the evaluator measures the rendering below too).
  assert {
    condition = length(replace(jsonencode({
      Version = "2012-10-17"
      Statement = [for s in data.aws_iam_policy_document.deploy_boundary_guard.statement : merge(
        { Sid = s.sid, Effect = s.effect, Action = tolist(s.actions), Resource = tolist(s.resources) },
        length(s.condition) == 0 ? {} : { Condition = { for c in s.condition : c.test => { (c.variable) = tolist(c.values) } } },
      )]
    }), "/\\s/", "")) <= 6144 - 1500
    error_message = "zuz-prod-boundary-guard stays under IAM's 6,144-character managed-policy limit with 1,500 to spare"
  }

  # zuz-deploy has PowerUserAccess and the three fences as managed policies today; this makes five, and a role holds at most ten.
  assert {
    condition     = aws_iam_role.deploy.name == "zuz-deploy" && length(regexall("resource \"aws_iam_role_policy_attachment\" \"deploy_[a-z_]+\" \\{[^}]*role\\s+= aws_iam_role.deploy.name", file("envs/prod/main.tf"))) == 5
    error_message = "zuz-deploy has five attached managed policies (PowerUserAccess, the tag, service and send fences, and the boundary guard); the limit is ten, the tests keep it at eight or fewer"
  }

  # zuz-iam-scope's DenyGuardedRoles refuses zuz-deploy any attach, detach or inline-policy change on itself: it cannot drop the guard policy.
  assert {
    condition = alltrue([
      for a in ["iam:AttachRolePolicy", "iam:DetachRolePolicy", "iam:PutRolePolicy", "iam:DeleteRolePolicy", "iam:PutRolePermissionsBoundary", "iam:DeleteRolePermissionsBoundary", "iam:UpdateAssumeRolePolicy"] :
      contains(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.actions if s.sid == "DenyGuardedRoles"]), a)
      ]) && one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.effect if s.sid == "DenyGuardedRoles"]) == "Deny" && contains(
      one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.resources if s.sid == "DenyGuardedRoles"]), "arn:aws:iam::333333333333:role/zuz-deploy"
    ) && length(one([for s in data.aws_iam_policy_document.deploy_iam.statement : s.condition if s.sid == "DenyGuardedRoles"])) == 0
    error_message = "DenyGuardedRoles (zuz-iam-scope) unconditionally denies zuz-deploy attaching or detaching a policy on itself, so it cannot detach zuz-prod-boundary-guard"
  }

  # The Terraform shape: the boundary and its guard are resources the operator applies; nothing grants zuz-deploy iam:CreatePolicy.
  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.deploy_iam.statement : !anytrue([for a in coalesce(s.actions, []) : a == "iam:CreatePolicy" || a == "iam:*"]) if s.effect == "Allow"
    ])
    error_message = "zuz-iam-scope grants no iam:CreatePolicy: the two policies are created and changed by an operator apply only"
  }

  # The statements for the evaluator runs below.
  assert {
    condition     = length(output.deploy_boundary_guard_statements) == 4
    error_message = "the guard policy exposes its four statements for the probes"
  }
}

# ---- the model: the guard policy's rendering against probes, then broken versions ---------------------------------------------

run "guard_model_faithful_rendering" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.zuz_deploy_cannot_create_an_unbounded_role_or_change_the_boundary.deploy_boundary_guard_statements : merge(
        { Sid = s.sid, Effect = s.effect, Action = s.actions, Resource = s.resources },
        length(try(s.conditions, [])) == 0 ? {} : { Condition = { for c in s.conditions : c.test => { (c.variable) = c.values } } },
      )]
    })
    probes = var.guard_probes
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "every probe gets its expected verdict (wrong: ${join(", ", output.mismatches)})"
  }

  assert {
    condition     = output.probe_count == 25
    error_message = "the probe set is the one this file lists (25)"
  }
}

# The card's worry: a DenyUnboundedRoles written with StringNotEqualsIfExists. IAM treats a missing key as true for IfExists, so the deny
# still applies to a role with no boundary; the model agrees (this pins the behaviour, and fails if the policy is ever rewritten in a form
# that lets an unbounded role through).
run "guard_model_stringnotequalsifexists_still_denies_a_role_with_no_boundary" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.zuz_deploy_cannot_create_an_unbounded_role_or_change_the_boundary.deploy_boundary_guard_statements : merge(
        { Sid = s.sid, Effect = s.effect, Action = s.actions, Resource = s.resources },
        length(try(s.conditions, [])) == 0 ? {} : { Condition = { for c in s.conditions : "${c.test}IfExists" => { (c.variable) = c.values } } },
      )]
    })
    probes = var.guard_probes
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "the IfExists form denies the same probes (wrong: ${join(", ", output.mismatches)})"
  }
}

# A DenyUnboundedRoles that tests only for a missing boundary (Null) lets a role with some other boundary through.
run "guard_model_broken_null_only_lets_a_role_with_another_boundary_through" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.zuz_deploy_cannot_create_an_unbounded_role_or_change_the_boundary.deploy_boundary_guard_statements : merge(
        { Sid = s.sid, Effect = s.effect, Action = s.actions, Resource = s.resources },
        length(try(s.conditions, [])) == 0 ? {} : { Condition = { Null = { "iam:PermissionsBoundary" = ["true"] } } },
      )]
    })
    probes = var.guard_probes
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(sort([for k, p in var.guard_probes : k if strcontains(k, "other_boundary") && p.denied]))
    error_message = "exactly the probes that name another boundary are let through (got: ${join(", ", output.mismatches)})"
  }
}

# A guard whose DenyUnboundedRoles lacks the condition denies every zuz-* role change, a bounded one too: the bounded probes catch it.
run "guard_model_broken_without_the_condition_refuses_bounded_roles" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version   = "2012-10-17"
      Statement = [for s in run.zuz_deploy_cannot_create_an_unbounded_role_or_change_the_boundary.deploy_boundary_guard_statements : { Sid = s.sid, Effect = s.effect, Action = s.actions, Resource = s.resources }]
    })
    probes = var.guard_probes
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(sort([for k, p in var.guard_probes : k if strcontains(k, "_bounded_") && !p.denied]))
    error_message = "exactly the probes of bounded roles are refused (got: ${join(", ", output.mismatches)})"
  }
}

# A guard without the boundary-policy statement leaves the boundary open to a new default version.
run "guard_model_broken_without_the_policy_statement_lets_the_boundary_change" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = jsonencode({
      Version = "2012-10-17"
      Statement = [for s in run.zuz_deploy_cannot_create_an_unbounded_role_or_change_the_boundary.deploy_boundary_guard_statements : merge(
        { Sid = s.sid, Effect = s.effect, Action = s.actions, Resource = s.resources },
        length(try(s.conditions, [])) == 0 ? {} : { Condition = { for c in s.conditions : c.test => { (c.variable) = c.values } } },
      ) if s.sid != "DenyBoundaryPolicies"]
    })
    probes = var.guard_probes
  }

  assert {
    condition     = length(output.mismatches) == 6 && alltrue([for m in output.mismatches : startswith(m, "policy_")])
    error_message = "exactly the six policy-change probes are let through (got: ${join(", ", output.mismatches)})"
  }
}

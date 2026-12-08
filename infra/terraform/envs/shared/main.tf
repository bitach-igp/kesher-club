# club-shared: Organization management, ECR, Route 53, CI OIDC role, org CloudTrail, Security
# Hub and the vault-locked backup destination. No workloads run here.

provider "aws" {
  region              = var.region
  allowed_account_ids = [var.shared_account_id]
  default_tags {
    tags = {
      Project     = "zuz"
      Environment = "shared"
      ManagedBy   = "terraform"
    }
  }
}

data "aws_partition" "current" {}

locals {
  deploy_role_arns = { for k, a in aws_organizations_account.member : k => "arn:${data.aws_partition.current.partition}:iam::${a.id}:role/zuz-deploy" }
  member_ids       = [for a in aws_organizations_account.member : a.id]
  # T-0094: staging's read-only plan role (created by envs/staging), the only role the plan role may assume.
  staging_plan_role_arn = "arn:${data.aws_partition.current.partition}:iam::${aws_organizations_account.member["staging"].id}:role/zuz-plan"
  # T-0076: staging's zuz-deploy-record (created by envs/staging, T-0089), composed so it need not exist yet: only the staging-deploy
  # role may assume it.
  staging_record_role_arn = "arn:${data.aws_partition.current.partition}:iam::${aws_organizations_account.member["staging"].id}:role/zuz-deploy-record"

  # T-0086: the two CI roles that push images, composed from the account id and the role name rather than read from module.oidc,
  # because module.oidc takes the repositories' ARNs (a cycle otherwise). The outputs release_role_arn and ci_role_arn fail the plan
  # if module.oidc's roles ever differ from these. Both names are passed to module.oidc, so they cannot drift apart.
  ci_role_name      = "zuz-github-ci"
  release_role_name = "zuz-github-release"
  ci_role_arn       = "arn:${data.aws_partition.current.partition}:iam::${var.shared_account_id}:role/${local.ci_role_name}"
  release_role_arn  = "arn:${data.aws_partition.current.partition}:iam::${var.shared_account_id}:role/${local.release_role_name}"
  # Every CI role (zuz-github-ci, -ci-prod, -plan, -staging-deploy, -release) and any later zuz-* role in club-shared: denied the
  # repository-admin actions (policy, lifecycle, mutability, deletion). The identity that applies this root must NEVER be named zuz-*
  # (module.ecr fails the plan if it is): it would lock itself out of the repositories (docs/setup/release.md).
  denied_admin_principal_pattern = "arn:${data.aws_partition.current.partition}:iam::${var.shared_account_id}:role/zuz-*"
  # Who may pull (module.ecr narrows each repository's pull Allow to these): release images by staging's and prod's ECS task execution
  # roles (modules/ecs-service and modules/migrate-task name them <zuz-env>-<service>-execution) and the prod pipeline's verify build;
  # preview images by the preview stacks' execution roles (zuz-preview-<pr>-<service>-execution) in staging only, never by prod.
  prod_pipeline_verify_role_arn = "arn:${data.aws_partition.current.partition}:iam::${aws_organizations_account.member["prod"].id}:role/zuz-prod-pipeline-verify"
  release_pull_principal_patterns = [
    "arn:${data.aws_partition.current.partition}:iam::${aws_organizations_account.member["staging"].id}:role/zuz-staging-*-execution",
    "arn:${data.aws_partition.current.partition}:iam::${aws_organizations_account.member["prod"].id}:role/zuz-prod-*-execution",
    local.prod_pipeline_verify_role_arn,
  ]
  # T-1282: the verify build alone may also describe release images (ecr:DescribeImages, for Verify's "all five images exist"); the
  # execution roles only pull. module.ecr refuses a describe pattern that is not a release pull pattern.
  release_describe_principal_patterns = [local.prod_pipeline_verify_role_arn]
  preview_pull_principal_patterns = [
    "arn:${data.aws_partition.current.partition}:iam::${aws_organizations_account.member["staging"].id}:role/zuz-preview-*-execution",
  ]
  # T-0087: the release record, one String parameter per release tag in club-shared (release.yml's record job writes it). Composed
  # from this root's region and account, so the module names neither.
  release_record_parameter_arn = "arn:${data.aws_partition.current.partition}:ssm:${var.region}:${var.shared_account_id}:parameter/zuz/release/images/*"
}

# ---- Organization ------------------------------------------------------------------------------

resource "aws_organizations_organization" "this" {
  feature_set = "ALL"
  aws_service_access_principals = [
    "cloudtrail.amazonaws.com",
    "securityhub.amazonaws.com",
    "backup.amazonaws.com",
    "sso.amazonaws.com",
  ]
  # T-1271: resource control policies beside SCPs (enabling them attaches AWS's RCPFullAWSAccess everywhere, which changes nothing).
  enabled_policy_types = ["SERVICE_CONTROL_POLICY", "RESOURCE_CONTROL_POLICY"]
}

resource "aws_organizations_account" "member" {
  for_each = var.member_accounts

  name                       = each.value.name
  email                      = each.value.email
  role_name                  = "OrganizationAccountAccessRole"
  iam_user_access_to_billing = "DENY"
  close_on_deletion          = false
  tags                       = { Environment = each.key }

  lifecycle {
    ignore_changes = [role_name]
  }
}

data "aws_iam_policy_document" "scp" {
  statement {
    sid       = "DenyLeavingOrganization"
    effect    = "Deny"
    actions   = ["organizations:LeaveOrganization"]
    resources = ["*"]
  }

  statement {
    sid    = "ProtectAuditTrailAndGuardrails"
    effect = "Deny"
    actions = [
      "cloudtrail:StopLogging",
      "cloudtrail:DeleteTrail",
      "cloudtrail:UpdateTrail",
      "s3:PutAccountPublicAccessBlock",
      "securityhub:DisableSecurityHub",
      "backup:DeleteBackupVaultLockConfiguration",
    ]
    resources = ["*"]
  }

  statement {
    sid    = "DenyRegionsOutsideAllowList"
    effect = "Deny"
    not_actions = [
      "a4b:*", "access-analyzer:*", "account:*", "acm:*", "aws-marketplace:*", "aws-portal:*",
      "budgets:*", "ce:*", "cloudfront:*", "cur:*", "globalaccelerator:*", "health:*", "iam:*",
      "kms:*", "organizations:*", "pricing:*", "route53:*", "route53domains:*", "s3:GetAccountPublicAccessBlock",
      "s3:ListAllMyBuckets", "shield:*", "sso:*", "sts:*", "support:*", "tag:*", "trustedadvisor:*",
      "waf:*", "wafv2:*",
    ]
    resources = ["*"]
    condition {
      test     = "StringNotEquals"
      variable = "aws:RequestedRegion"
      values   = var.allowed_regions
    }
  }

  # T-0089 (T-0076 decision (c)): staging's deploy record, which the prod soak gate reads, may be written only by staging's
  # zuz-deploy-record, whatever any other principal's IAM policies say (OrganizationAccountAccessRole and zuz-deploy included). The
  # exemption names the staging member account's id, so a role of that name in another account is not exempt. An SCP does not bind
  # service-linked roles (nor this management account). A stale deploy-in-progress marker is therefore cleared only by a successful
  # staging deploy, or by the audited recovery in docs/setup/deploy.md (T-0090): relax this statement by reviewed pull request, delete
  # the marker, revert.
  # CUT-OVER: present only when var.staging_deploy_cutover is true (T-0090 flips it): before that deploy.yml still writes the record as
  # staging's zuz-deploy, which this statement would refuse.
  dynamic "statement" {
    for_each = var.staging_deploy_cutover ? ["ProtectStagingDeployRecord"] : []
    content {
      sid    = statement.value
      effect = "Deny"
      actions = [
        "ssm:PutParameter", "ssm:DeleteParameter", "ssm:DeleteParameters", "ssm:LabelParameterVersion", "ssm:UnlabelParameterVersion",
        "ssm:AddTagsToResource", "ssm:RemoveTagsFromResource", "ssm:PutResourcePolicy", "ssm:DeleteResourcePolicy",
      ]
      resources = [
        "arn:${data.aws_partition.current.partition}:ssm:*:*:parameter/zuz/staging/deployed-*",
        "arn:${data.aws_partition.current.partition}:ssm:*:*:parameter/zuz/staging/deploy-in-progress*",
      ]
      condition {
        test     = "ArnNotEquals"
        variable = "aws:PrincipalArn"
        values   = [local.staging_record_role_arn]
      }
    }
  }
}

resource "aws_organizations_policy" "guardrails" {
  name        = "zuz-guardrails"
  description = "Region allow-list, audit-trail protection, no leaving the Organization"
  type        = "SERVICE_CONTROL_POLICY"
  content     = data.aws_iam_policy_document.scp.json
}

resource "aws_organizations_policy_attachment" "guardrails" {
  policy_id = aws_organizations_policy.guardrails.id
  target_id = aws_organizations_organization.this.roots[0].id
}

# ---- T-1271: no staging zuz-* role trusts a principal outside the organization (RCP) ------------------------------------------
# T-0039 lets staging's zuz-deploy (which every pull-request preview job reaches) create a zuz-* role only with zuz-deploy-boundary,
# but IAM has no condition key on a trust policy's principals: a preview could create a bounded role with broad permissions that
# trusts an account outside the organization (or a SAML provider it creates), lasting access to staging outside GitHub. A resource
# control policy on the staging member account refuses the assume itself, whatever the role's trust says:
#   - sts:AssumeRole by a principal outside the organization, AWS service principals left alone (AWS's data-perimeter example
#     EnforceOrgIdentities). sts:TagSession and sts:SetSourceIdentity are not listed: STS authorizes them only within an assume call,
#     which the Deny of the assume already refuses, and listing them would also refuse a federated session that carries tags.
#   - sts:AssumeRoleWithWebIdentity unless the token is GitHub's and its subject this repository's (EnforceTrustedOIDCTenants). A web
#     identity has no aws:PrincipalOrgID, so the organization condition would refuse GitHub's OIDC federation outright. No staging
#     role trusts GitHub today (the GitHub roles are in club-shared), and zuz-deploy cannot create an OIDC provider.
#   - sts:AssumeRoleWithSAML: no staging zuz-* role trusts a SAML provider (Identity Center's roles are AWSReservedSSO_*, and the
#     Identity Center SAML provider serves the Client VPN only).
# Not gated on staging_deploy_cutover: every staging role a workflow reaches is assumed by a club-shared role session (inside the
# organization), and RCPs bind neither club-shared (the management account) nor service-linked roles. Out of scope: prod's roles,
# roles not named zuz-* (zuz-deploy may create no other), and a service principal used as a confused deputy (services are left alone).
locals {
  staging_zuz_role_arns = "arn:${data.aws_partition.current.partition}:iam::${aws_organizations_account.member["staging"].id}:role/zuz-*"
  github_sub_key        = "token.actions.githubusercontent.com:sub"
}

data "aws_iam_policy_document" "staging_external_trust" {
  statement {
    sid       = "DenyAssumeRoleOutsideOrganization"
    effect    = "Deny"
    actions   = ["sts:AssumeRole"]
    resources = [local.staging_zuz_role_arns]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "StringNotEqualsIfExists"
      variable = "aws:PrincipalOrgID"
      values   = [aws_organizations_organization.this.id]
    }
    condition {
      test     = "BoolIfExists"
      variable = "aws:PrincipalIsAWSService"
      values   = ["false"]
    }
  }

  statement {
    sid       = "DenyWebIdentityOtherThanGitHub"
    effect    = "Deny"
    actions   = ["sts:AssumeRoleWithWebIdentity"]
    resources = [local.staging_zuz_role_arns]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Null"
      variable = local.github_sub_key
      values   = ["true"]
    }
  }

  statement {
    sid       = "DenyWebIdentityOutsideRepository"
    effect    = "Deny"
    actions   = ["sts:AssumeRoleWithWebIdentity"]
    resources = [local.staging_zuz_role_arns]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    # Every subject shape this repository's tokens carry (default or T-0074's template) starts repo:<owner>/<repo>: and the colon keeps
    # a sibling repository (<repo>-fork) out.
    condition {
      test     = "StringNotLikeIfExists"
      variable = local.github_sub_key
      values   = ["repo:${var.github_repository}:*"]
    }
  }

  statement {
    sid       = "DenySamlFederation"
    effect    = "Deny"
    actions   = ["sts:AssumeRoleWithSAML"]
    resources = [local.staging_zuz_role_arns]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
  }
}

# Probes: request contexts with the verdict the RCP must give (denied = true: refused). Evaluated below against the policy as declared
# and as rendered; the plan fails if the declared policy gets one wrong (tests/shared-external-trust.tftest.hcl also feeds broken
# renderings through the same evaluator).
locals {
  staging_role_arn_prefix = "arn:${data.aws_partition.current.partition}:iam::${aws_organizations_account.member["staging"].id}:role/"
  github_subject_prefix   = "repo:${var.github_repository}"
  staging_external_trust_probes = {
    outside_organization     = { action = "sts:AssumeRole", role = "zuz-x-probe", denied = true, context = { "aws:PrincipalOrgID" = "o-outside00000", "aws:PrincipalIsAWSService" = "false" } }
    outside_any_organization = { action = "sts:AssumeRole", role = "zuz-deploy", denied = true, context = { "aws:PrincipalIsAWSService" = "false" } }
    # zuz-github-staging-deploy (club-shared) assuming zuz-deploy-record: deploy.yml's path.
    organization_principal = { action = "sts:AssumeRole", role = "zuz-deploy-record", denied = false, context = { "aws:PrincipalOrgID" = aws_organizations_organization.this.id, "aws:PrincipalIsAWSService" = "false" } }
    # ecs-tasks, monitoring.rds, backup and vpc-flow-logs assume staging's zuz-* roles as service principals.
    aws_service               = { action = "sts:AssumeRole", role = "zuz-staging-api-task", denied = false, context = { "aws:PrincipalIsAWSService" = "true" } }
    github_this_repository    = { action = "sts:AssumeRoleWithWebIdentity", role = "zuz-x-probe", denied = false, context = { (local.github_sub_key) = "${local.github_subject_prefix}:environment:staging:ref:refs/heads/main:job_workflow_ref:${var.github_repository}/.github/workflows/deploy.yml@refs/heads/main", "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com" } }
    github_other_owner        = { action = "sts:AssumeRoleWithWebIdentity", role = "zuz-x-probe", denied = true, context = { (local.github_sub_key) = "repo:not-${var.github_repository}:ref:refs/heads/main", "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com" } }
    github_sibling_repository = { action = "sts:AssumeRoleWithWebIdentity", role = "zuz-x-probe", denied = true, context = { (local.github_sub_key) = "${local.github_subject_prefix}-fork:ref:refs/heads/main", "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com" } }
    other_oidc_provider       = { action = "sts:AssumeRoleWithWebIdentity", role = "zuz-x-probe", denied = true, context = { "accounts.google.com:sub" = "100000000000000000000" } }
    saml_federation           = { action = "sts:AssumeRoleWithSAML", role = "zuz-x-probe", denied = true, context = { "saml:aud" = "https://signin.aws.amazon.com/saml" } }
  }

  # One shape for the declared statements and the rendered JSON: an element the evaluator does not model marks the statement
  # unsupported, and an unsupported statement judges no probe (null).
  staging_external_trust_raw = {
    declared = [for s in data.aws_iam_policy_document.staging_external_trust.statement : {
      sid        = s.sid
      deny       = s.effect == "Deny"
      everyone   = s.principals == null ? false : length(s.principals) == 1 && alltrue([for p in s.principals : p.type == "*" && toset(p.identifiers) == toset(["*"])])
      supported  = alltrue([for x in [s.not_actions, s.not_resources, s.not_principals] : x == null ? true : length(x) == 0])
      actions    = s.actions == null ? [] : tolist(s.actions)
      resources  = s.resources == null ? [] : tolist(s.resources)
      conditions = [for c in(s.condition == null ? [] : s.condition) : { op = c.test, key = c.variable, values = tolist(c.values) }]
    }]
    rendered = [for s in try(flatten([jsondecode(data.aws_iam_policy_document.staging_external_trust.json).Statement]), []) : {
      sid        = try(s.Sid, "")
      deny       = try(s.Effect, "") == "Deny"
      everyone   = try(s.Principal == "*", false) || contains(try(flatten([s.Principal.AWS]), []), "*")
      supported  = length(setintersection(keys(s), ["NotAction", "NotResource", "NotPrincipal"])) == 0
      actions    = try(flatten([s.Action]), [])
      resources  = try(flatten([s.Resource]), [])
      conditions = flatten([for op, kv in try(s.Condition, {}) : [for k, v in kv : { op = op, key = k, values = [for x in flatten([v]) : tostring(x)] }]])
    }]
  }

  # IAM's wildcards as anchored regexes (`*` any run, `?` one character, everything else literal); actions and keys case-insensitive.
  staging_external_trust_candidates = {
    for name, statements in local.staging_external_trust_raw : name => [for s in statements : {
      sid          = s.sid
      deny         = s.deny
      everyone     = s.everyone
      supported    = s.supported && alltrue([for c in s.conditions : contains(local.iam_modelled_operators, c.op)])
      actions      = [for a in s.actions : lower(a)]
      resources    = s.resources
      action_res   = [for a in s.actions : "^${replace(replace(replace(lower(a), "/([.+^$(){}|\\[\\]\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$"]
      resource_res = [for r in s.resources : "^${replace(replace(replace(r, "/([.+^$(){}|\\[\\]\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$"]
      conditions = [for c in s.conditions : {
        op        = c.op
        base      = trimsuffix(c.op, "IfExists")
        if_exists = endswith(c.op, "IfExists")
        key       = lower(c.key)
        values    = c.values
        value_res = [for v in c.values : "^${replace(replace(replace(v, "/([.+^$(){}|\\[\\]\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$"]
      }]
    }]
  }

  iam_modelled_operators = [
    "StringEquals", "StringEqualsIfExists", "StringNotEquals", "StringNotEqualsIfExists", "StringLike", "StringLikeIfExists",
    "StringNotLike", "StringNotLikeIfExists", "Bool", "BoolIfExists", "Null",
  ]

  # true: some Deny statement matches (refused); false: none does; null: a statement the evaluator cannot judge.
  staging_external_trust_verdicts = {
    for name, statements in local.staging_external_trust_candidates : name => {
      for probe, p in local.staging_external_trust_probes : probe => (
        anytrue([for s in statements : !s.supported]) ? null : anytrue([
          for s in statements : s.deny && s.everyone &&
          anytrue([for re in s.action_res : can(regex(re, lower(p.action)))]) &&
          anytrue([for re in s.resource_res : can(regex(re, "${local.staging_role_arn_prefix}${p.role}"))]) &&
          alltrue([
            for c in s.conditions : (
              contains([for k in keys(p.context) : lower(k)], c.key)
              ? (
                c.base == "StringEquals" ? contains(c.values, lookup({ for k, v in p.context : lower(k) => v }, c.key, "")) :
                c.base == "StringNotEquals" ? !contains(c.values, lookup({ for k, v in p.context : lower(k) => v }, c.key, "")) :
                c.base == "StringLike" ? anytrue([for re in c.value_res : can(regex(re, lookup({ for k, v in p.context : lower(k) => v }, c.key, "")))]) :
                c.base == "StringNotLike" ? !anytrue([for re in c.value_res : can(regex(re, lookup({ for k, v in p.context : lower(k) => v }, c.key, "")))]) :
                c.base == "Bool" ? contains([for v in c.values : lower(v)], lower(lookup({ for k, v in p.context : lower(k) => v }, c.key, ""))) :
                c.op == "Null" && try(lower(c.values[0]), "") == "false"
              )
              # A missing key: ...IfExists and the negated operators are true, Null true is true, the others false.
              : (c.if_exists || contains(["StringNotEquals", "StringNotLike"], c.base) || (c.op == "Null" && try(lower(c.values[0]), "") == "true"))
            )
          ])
        ])
      )
    }
  }

  # The probes each candidate gets wrong, sorted (a null verdict is always wrong).
  staging_external_trust_mismatches = {
    for name, verdicts in local.staging_external_trust_verdicts : name => sort([
      for probe, p in local.staging_external_trust_probes : probe if verdicts[probe] == null ? true : verdicts[probe] != p.denied
    ])
  }
}

resource "aws_organizations_policy" "staging_external_trust" {
  name        = "zuz-staging-external-trust"
  description = "No staging zuz-* role may be assumed from outside the organization, by another identity provider or another repository (T-1271)"
  type        = "RESOURCE_CONTROL_POLICY"
  # Depends on aws_organizations_organization.this through the organization id, so RCPs are enabled first.
  content = data.aws_iam_policy_document.staging_external_trust.json

  lifecycle {
    precondition {
      condition     = length(local.staging_external_trust_mismatches.declared) == 0
      error_message = "zuz-staging-external-trust gets these probes wrong: ${join(", ", local.staging_external_trust_mismatches.declared)} (T-1271)."
    }
  }
}

# The staging member account alone: prod's roles are a separate follow-up.
resource "aws_organizations_policy_attachment" "staging_external_trust" {
  policy_id = aws_organizations_policy.staging_external_trust.id
  target_id = aws_organizations_account.member["staging"].id
}

# ---- account-wide S3 guard and log bucket ------------------------------------------------------

resource "aws_s3_account_public_access_block" "this" {
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

module "logs_bucket" {
  source = "../../modules/log-bucket"
  name   = "zuz-shared-logs-${var.shared_account_id}"
}

# ---- KMS ---------------------------------------------------------------------------------------

module "kms_ecr" {
  source      = "../../modules/kms"
  name        = "zuz-shared-ecr"
  description = "Container images in ECR"
}

module "kms_audit" {
  source             = "../../modules/kms"
  name               = "zuz-shared-audit"
  description        = "Organization CloudTrail logs in S3 and CloudWatch"
  service_principals = ["cloudtrail.amazonaws.com", "logs.${var.region}.amazonaws.com"]
}

module "kms_backup" {
  source            = "../../modules/kms"
  name              = "zuz-shared-backup"
  description       = "Cross-account backup copies in the locked vault"
  cross_account_ids = local.member_ids
}

# ---- ECR ---------------------------------------------------------------------------------------

# T-0086 (T-0075's module): release repositories zuz/<app>, pushable only by zuz-github-release (release.yml on main), and pull-request
# preview repositories zuz-preview/<app>, pushable only by zuz-github-ci (preview.yml). Each repository's own policy denies the push to
# every other principal and the admin actions to every role/zuz-*, so a later, broader identity grant cannot reopen either. Release
# images are kept forever; previews expire after 14 days. Pull: local.release_pull_principal_patterns, local.preview_pull_principal_patterns;
# describe (release only, T-1282): local.release_describe_principal_patterns.
module "ecr" {
  source = "../../modules/ecr-repositories"

  release_apps = var.ecr_repositories
  preview_apps = var.preview_ecr_repositories
  kms_key_arn  = module.kms_ecr.key_arn

  release_pull_account_ids        = [aws_organizations_account.member["staging"].id, aws_organizations_account.member["prod"].id]
  release_pull_principal_patterns = local.release_pull_principal_patterns
  # T-1282: release repositories only; previews are never described from another account.
  release_describe_principal_patterns = local.release_describe_principal_patterns
  preview_pull_account_ids            = [aws_organizations_account.member["staging"].id]
  preview_pull_principal_patterns     = local.preview_pull_principal_patterns

  release_pusher_role_arns       = [local.release_role_arn]
  preview_pusher_role_arns       = [local.ci_role_arn]
  denied_admin_principal_pattern = local.denied_admin_principal_pattern
}

# Enhanced scanning (T-0049): Amazon Inspector scans every image in the registry when it is pushed (the rule is
# SCAN_ON_PUSH; a CONTINUOUS_SCAN rule would also rescan as new advisories appear, a later choice). The release
# workflow waits for that scan and fails on a critical finding that has a fix. Enhanced scanning is a registry
# setting and replaces the repositories' basic `scan_on_push` (kept in module.ecr, so the repositories fall back to
# basic scanning if this is ever removed). The filter zuz/* does not match zuz-preview/*: previews get no Inspector scan (T-0075).
resource "aws_inspector2_enabler" "ecr" {
  account_ids    = [var.shared_account_id]
  resource_types = ["ECR"]
}

resource "aws_ecr_registry_scanning_configuration" "this" {
  scan_type = "ENHANCED"

  rule {
    scan_frequency = "SCAN_ON_PUSH"
    repository_filter {
      filter      = "zuz/*"
      filter_type = "WILDCARD"
    }
  }

  depends_on = [aws_inspector2_enabler.ecr]
}

# ---- Route 53 ----------------------------------------------------------------------------------

resource "aws_route53_zone" "root" {
  name    = var.root_domain
  comment = "Zuz public zone; records are written by env roots through the CI role"
}

module "mail_records" {
  source               = "../../modules/mail-records"
  zone_id              = aws_route53_zone.root.zone_id
  domain               = var.root_domain
  dmarc_policy         = var.dmarc_policy
  dmarc_report_address = var.dmarc_report_address
  dkim                 = var.postmark_dkim
  ses_identities       = var.ses_identities
  caa_report_address   = var.caa_report_address
}

# T-1153: the Amazon SES identities of the environments; the zone holds their DKIM CNAMEs and MAIL FROM records. Each environment root
# (ses_enabled = true) outputs ses_identity; paste that object under its key here and apply, then SES verifies the domain.
variable "ses_identities" {
  description = "SES identity DNS by environment (staging, prod): domain, region, mail_from_domain and the three dkim_tokens, as the environment's ses_identity output prints them. Empty writes no SES record."
  type = map(object({
    domain           = string
    region           = string
    mail_from_domain = string
    dkim_tokens      = list(string)
  }))
  default = {}
}

resource "aws_route53_query_log" "root" {
  zone_id                  = aws_route53_zone.root.zone_id
  cloudwatch_log_group_arn = aws_cloudwatch_log_group.dns.arn
  depends_on               = [aws_cloudwatch_log_resource_policy.dns]
}

resource "aws_cloudwatch_log_group" "dns" {
  name              = "/aws/route53/${var.root_domain}"
  retention_in_days = 90
  kms_key_id        = module.kms_audit.key_arn
}

data "aws_iam_policy_document" "dns_logs" {
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.dns.arn}:*"]
    principals {
      type        = "Service"
      identifiers = ["route53.amazonaws.com"]
    }
  }
}

resource "aws_cloudwatch_log_resource_policy" "dns" {
  policy_name     = "route53-query-logging"
  policy_document = data.aws_iam_policy_document.dns_logs.json
}

# ---- CI role (GitHub OIDC) ---------------------------------------------------------------------

data "aws_s3_bucket" "state" {
  bucket = var.state_bucket_name
}

data "aws_dynamodb_table" "lock" {
  name = var.lock_table_name
}

data "aws_kms_alias" "state" {
  name = "alias/zuz-terraform-state"
}

# Five roles (T-0070, T-0094, T-0076, T-0086): zuz-github-ci for deploy.yml's verify job on main, pull-request previews and
# deploy-web.yml on staging (assumes staging's zuz-deploy only; preview state only; pushes only zuz-preview/*, reads zuz/*),
# zuz-github-release for release.yml on main (the only role that pushes zuz/*; no role to assume, no state),
# zuz-github-staging-deploy for deploy.yml on environment:staging from main alone (assumes staging's zuz-deploy and zuz-deploy-record,
# writes staging's state), zuz-github-ci-prod (trusts no GitHub subject; T-0078 re-trusts it to the prod pipeline) and zuz-github-plan
# (terraform-plan.yml on pull requests, read-only).
# The non-prod and staging-deploy roles may change DNS records only under staging.<root_domain>: staging's `domain` must stay there
# (docs/setup/release.md).
module "oidc" {
  source               = "../../modules/oidc"
  github_repository    = var.github_repository
  role_name            = local.ci_role_name
  assumable_role_arns  = [local.deploy_role_arns["staging"]]
  prod_deploy_role_arn = local.deploy_role_arns["prod"]
  staging_domain       = "staging.${var.root_domain}"
  hosted_zone_arns     = [aws_route53_zone.root.arn]
  state_bucket_arn     = data.aws_s3_bucket.state.arn
  state_lock_table_arn = data.aws_dynamodb_table.lock.arn
  state_kms_key_arn    = data.aws_kms_alias.state.target_key_arn

  # T-0094: the read-only plan role (pull_request only) assumes staging's zuz-plan and reads staging's state.
  plan_assumable_role_arn = local.staging_plan_role_arn

  # T-0076: deploy.yml on environment:staging runs as its own role, the only one that may assume staging's zuz-deploy-record.
  staging_record_role_arn            = local.staging_record_role_arn
  staging_deploy_assumable_role_arns = [local.deploy_role_arns["staging"], local.staging_record_role_arn]
  # CUT-OVER (T-0076, T-0089, T-0090). true (the default since T-0090, which moved deploy.yml's staging job to
  # zuz-github-staging-deploy and its record writes to zuz-deploy-record): zuz-github-ci no longer trusts deploy.yml on
  # environment:staging and no longer reaches envs/staging.tfstate, so a pull-request job reaches neither staging's state nor the
  # record role. One switch for this root (var.staging_deploy_cutover also gates the SCP statement ProtectStagingDeployRecord), so the
  # role cut-over and the record deny cannot be flipped apart. Apply it in the order of docs/setup/release.md, "Roll-out of the
  # staging deploy record" (this root first, with no staging deploy running); -var staging_deploy_cutover=false is the back-out.
  staging_deploy_cutover = var.staging_deploy_cutover

  # T-0086: release.yml on main runs as its own role, the only one that may push to the release repositories; the non-prod role pushes
  # only the previews and reads the release repositories.
  release_role_name       = local.release_role_name
  release_repository_arns = values(module.ecr.release_repository_arns)
  preview_repository_arns = values(module.ecr.preview_repository_arns)

  # T-0087: only the release role writes the release record (create, never overwrite); the non-prod and prod roles read it.
  release_record_parameter_arn = local.release_record_parameter_arn
}

# ---- Organization CloudTrail -------------------------------------------------------------------

resource "aws_s3_bucket" "cloudtrail" {
  bucket = "zuz-org-cloudtrail-${var.shared_account_id}"
}

resource "aws_s3_bucket_public_access_block" "cloudtrail" {
  bucket                  = aws_s3_bucket.cloudtrail.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "cloudtrail" {
  bucket = aws_s3_bucket.cloudtrail.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "cloudtrail" {
  bucket = aws_s3_bucket.cloudtrail.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = module.kms_audit.key_arn
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_logging" "cloudtrail" {
  bucket        = aws_s3_bucket.cloudtrail.id
  target_bucket = module.logs_bucket.bucket_name
  target_prefix = "s3/cloudtrail/"
}

resource "aws_s3_bucket_lifecycle_configuration" "cloudtrail" {
  bucket = aws_s3_bucket.cloudtrail.id
  rule {
    id     = "retain-seven-years"
    status = "Enabled"
    filter {}
    transition {
      days          = 90
      storage_class = "GLACIER_IR"
    }
    expiration {
      days = 2557
    }
  }
}

data "aws_iam_policy_document" "cloudtrail_bucket" {
  statement {
    sid       = "AWSCloudTrailAclCheck"
    actions   = ["s3:GetBucketAcl"]
    resources = [aws_s3_bucket.cloudtrail.arn]
    principals {
      type        = "Service"
      identifiers = ["cloudtrail.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceArn"
      values   = ["arn:${data.aws_partition.current.partition}:cloudtrail:${var.region}:${var.shared_account_id}:trail/zuz-org"]
    }
  }

  statement {
    sid     = "AWSCloudTrailWrite"
    actions = ["s3:PutObject"]
    resources = [
      "${aws_s3_bucket.cloudtrail.arn}/AWSLogs/${var.shared_account_id}/*",
      "${aws_s3_bucket.cloudtrail.arn}/AWSLogs/${aws_organizations_organization.this.id}/*",
    ]
    principals {
      type        = "Service"
      identifiers = ["cloudtrail.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "s3:x-amz-acl"
      values   = ["bucket-owner-full-control"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceArn"
      values   = ["arn:${data.aws_partition.current.partition}:cloudtrail:${var.region}:${var.shared_account_id}:trail/zuz-org"]
    }
  }

  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.cloudtrail.arn, "${aws_s3_bucket.cloudtrail.arn}/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "cloudtrail" {
  bucket = aws_s3_bucket.cloudtrail.id
  policy = data.aws_iam_policy_document.cloudtrail_bucket.json
}

resource "aws_cloudwatch_log_group" "cloudtrail" {
  name              = "/zuz/org-cloudtrail"
  retention_in_days = 365
  kms_key_id        = module.kms_audit.key_arn
}

data "aws_iam_policy_document" "cloudtrail_logs_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["cloudtrail.amazonaws.com"]
    }
  }
}

# CloudTrail creates one log stream per account in the Organization under this group.
data "aws_iam_policy_document" "cloudtrail_logs" {
  #tfsec:ignore:aws-iam-no-policy-wildcards
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.cloudtrail.arn}:*"]
  }
}

resource "aws_iam_role" "cloudtrail_logs" {
  name               = "zuz-org-cloudtrail-logs"
  assume_role_policy = data.aws_iam_policy_document.cloudtrail_logs_trust.json
}

resource "aws_iam_role_policy" "cloudtrail_logs" {
  name   = "write-logs"
  role   = aws_iam_role.cloudtrail_logs.id
  policy = data.aws_iam_policy_document.cloudtrail_logs.json
}

resource "aws_cloudtrail" "org" {
  name                          = "zuz-org"
  s3_bucket_name                = aws_s3_bucket.cloudtrail.id
  is_organization_trail         = true
  is_multi_region_trail         = true
  include_global_service_events = true
  enable_log_file_validation    = true
  kms_key_id                    = module.kms_audit.key_arn
  cloud_watch_logs_group_arn    = "${aws_cloudwatch_log_group.cloudtrail.arn}:*"
  cloud_watch_logs_role_arn     = aws_iam_role.cloudtrail_logs.arn

  depends_on = [aws_s3_bucket_policy.cloudtrail, aws_organizations_organization.this]
}

# ---- Security Hub ------------------------------------------------------------------------------

resource "aws_securityhub_account" "this" {
  enable_default_standards  = false
  control_finding_generator = "SECURITY_CONTROL"
}

resource "aws_securityhub_organization_admin_account" "this" {
  admin_account_id = var.shared_account_id
  depends_on       = [aws_securityhub_account.this, aws_organizations_organization.this]
}

resource "aws_securityhub_organization_configuration" "this" {
  auto_enable = true
  depends_on  = [aws_securityhub_organization_admin_account.this]
}

resource "aws_securityhub_standards_subscription" "fsbp" {
  standards_arn = "arn:${data.aws_partition.current.partition}:securityhub:${var.region}::standards/aws-foundational-security-best-practices/v/1.0.0"
  depends_on    = [aws_securityhub_account.this]
}

# ---- Locked backup vault (DR destination) ------------------------------------------------------

resource "aws_backup_vault" "locked" {
  name        = "zuz-locked"
  kms_key_arn = module.kms_backup.key_arn
}

resource "aws_backup_vault_lock_configuration" "locked" {
  backup_vault_name   = aws_backup_vault.locked.name
  changeable_for_days = 3
  min_retention_days  = 35
  max_retention_days  = 400
}

data "aws_iam_policy_document" "vault" {
  statement {
    sid       = "MemberAccountsCopyIn"
    actions   = ["backup:CopyIntoBackupVault"]
    resources = [aws_backup_vault.locked.arn]
    principals {
      type        = "AWS"
      identifiers = [for id in local.member_ids : "arn:${data.aws_partition.current.partition}:iam::${id}:root"]
    }
  }
}

resource "aws_backup_vault_policy" "locked" {
  backup_vault_name = aws_backup_vault.locked.name
  policy            = data.aws_iam_policy_document.vault.json
}

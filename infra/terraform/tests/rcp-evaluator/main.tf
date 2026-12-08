# TEST ONLY (T-1271): a small model of how AWS evaluates a Deny-only resource control policy, used by
# tests/shared-external-trust.tftest.hcl to judge zuz-staging-external-trust's rendering, and broken versions of it, against fixed
# probes (request contexts with the verdict the policy must give). No root uses this module, and nothing here reaches AWS.
# T-1306 extends it for tests/shared-guardrails.tftest.hcl's SCP: policy_type SERVICE_CONTROL_POLICY (no Principal element: every
# statement binds every principal of the bound account), the caller's own probes, NotAction, and the Arn* operators.
#
# It is a model, not AWS: it proves the policy against our reading of IAM (anchored-regex wildcards, case-insensitive actions and keys,
# a missing key true for ...IfExists and the negated operators, false for the others, Null by its value), so it cannot catch a
# misreading the policy shares. The post-apply probe in docs/setup/release.md is the check against AWS itself. An operator or element
# the model does not know judges no probe (null), which counts as a mismatch, never as "allowed".

terraform {
  required_version = ">= 1.7"
}

variable "policy_json" {
  description = "The rendered RCP (what the AWS provider renders from envs/shared's data.aws_iam_policy_document.staging_external_trust)."
  type        = string
}

variable "organization_id" {
  description = "The organization's id, as the RCP's aws:PrincipalOrgID condition names it (built-in probes only)."
  type        = string
  default     = ""
}

variable "staging_role_arn_prefix" {
  description = "arn:<partition>:iam::<staging id>:role/ (the built-in probes' roles are appended)."
  type        = string
  default     = ""
}

variable "policy_type" {
  description = "RESOURCE_CONTROL_POLICY (statements bind the principals they name) or SERVICE_CONTROL_POLICY (no Principal: all)."
  type        = string
  default     = "RESOURCE_CONTROL_POLICY"

  validation {
    condition     = contains(["RESOURCE_CONTROL_POLICY", "SERVICE_CONTROL_POLICY"], var.policy_type)
    error_message = "policy_type is RESOURCE_CONTROL_POLICY or SERVICE_CONTROL_POLICY."
  }
}

variable "probes" {
  description = "The caller's probes (action, full resource ARN, expected verdict, request context); null keeps the built-in RCP probes."
  type = map(object({
    action   = string
    resource = string
    denied   = bool
    context  = map(string)
  }))
  default = null
}

locals {
  builtin_probes = {
    outside_organization     = { action = "sts:AssumeRole", role = "zuz-x-probe", denied = true, context = { "aws:PrincipalOrgID" = "o-outside00000", "aws:PrincipalIsAWSService" = "false" } }
    outside_any_organization = { action = "sts:AssumeRole", role = "zuz-deploy", denied = true, context = { "aws:PrincipalIsAWSService" = "false" } }
    # zuz-github-staging-deploy (club-shared) assuming zuz-deploy-record: deploy.yml's path.
    organization_principal = { action = "sts:AssumeRole", role = "zuz-deploy-record", denied = false, context = { "aws:PrincipalOrgID" = var.organization_id, "aws:PrincipalIsAWSService" = "false" } }
    # ecs-tasks, monitoring.rds, backup and vpc-flow-logs assume staging's zuz-* roles as service principals.
    aws_service = { action = "sts:AssumeRole", role = "zuz-staging-api-task", denied = false, context = { "aws:PrincipalIsAWSService" = "true" } }
    # No staging role is federated: any web identity (GitHub's included) and any SAML assertion is refused.
    github_web_identity = { action = "sts:AssumeRoleWithWebIdentity", role = "zuz-x-probe", denied = true, context = { "token.actions.githubusercontent.com:sub" = "repo:someone/else:ref:refs/heads/main", "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com" } }
    other_web_identity  = { action = "sts:AssumeRoleWithWebIdentity", role = "zuz-x-probe", denied = true, context = { "accounts.google.com:sub" = "100000000000000000000" } }
    saml_federation     = { action = "sts:AssumeRoleWithSAML", role = "zuz-x-probe", denied = true, context = { "saml:aud" = "https://signin.aws.amazon.com/saml" } }
  }
  probes = var.probes != null ? var.probes : { for k, p in local.builtin_probes : k => merge(p, { resource = "${var.staging_role_arn_prefix}${p.role}" }) }

  modelled_operators = [
    "StringEquals", "StringEqualsIfExists", "StringNotEquals", "StringNotEqualsIfExists", "StringLike", "StringLikeIfExists",
    "StringNotLike", "StringNotLikeIfExists", "Bool", "BoolIfExists", "Null",
    "ArnEquals", "ArnEqualsIfExists", "ArnLike", "ArnLikeIfExists", "ArnNotEquals", "ArnNotEqualsIfExists", "ArnNotLike", "ArnNotLikeIfExists",
  ]
  # IAM's ArnEquals and ArnLike both take wildcards (likewise their negations); ARNs compare case-sensitively, as the String* do here.
  like_ops     = ["StringLike", "ArnLike", "ArnEquals"]
  not_like_ops = ["StringNotLike", "ArnNotLike", "ArnNotEquals"]

  raw = [for s in try(flatten([jsondecode(var.policy_json).Statement]), []) : {
    sid        = try(s.Sid, "")
    deny       = try(s.Effect, "") == "Deny"
    everyone   = var.policy_type == "SERVICE_CONTROL_POLICY" || try(s.Principal == "*", false) || contains(try(flatten([s.Principal.AWS]), []), "*")
    supported  = length(setintersection(keys(s), ["NotResource", "NotPrincipal"])) == 0 && length(setintersection(keys(s), ["Action", "NotAction"])) == 1
    actions    = try(flatten([s.Action]), [])
    not_action = can(s.NotAction)
    not_acts   = try(flatten([s.NotAction]), [])
    resources  = try(flatten([s.Resource]), [])
    conditions = flatten([for op, kv in try(s.Condition, {}) : [for k, v in kv : { op = op, key = k, values = [for x in flatten([v]) : tostring(x)] }]])
  }]

  # IAM's wildcards as anchored regexes (`*` any run, `?` one character, everything else literal).
  statements = [for s in local.raw : {
    sid          = s.sid
    deny         = s.deny
    everyone     = s.everyone
    supported    = s.supported && alltrue([for c in s.conditions : contains(local.modelled_operators, c.op)])
    not_action   = s.not_action
    action_res   = [for a in(s.not_action ? s.not_acts : s.actions) : "^${replace(replace(replace(lower(a), "/([.+^$(){}|\\[\\]\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$"]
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

  contexts = { for probe, p in local.probes : probe => { for k, v in p.context : lower(k) => v } }

  # true: some Deny statement matches (refused); false: none does; null: a statement the model cannot judge.
  verdicts = {
    for probe, p in local.probes : probe => (
      anytrue([for s in local.statements : !s.supported]) ? null : anytrue([
        for s in local.statements : s.deny && s.everyone &&
        anytrue([for re in s.action_res : can(regex(re, lower(p.action)))]) != s.not_action &&
        anytrue([for re in s.resource_res : can(regex(re, p.resource))]) &&
        alltrue([
          for c in s.conditions : (
            contains(keys(local.contexts[probe]), c.key)
            ? (
              c.base == "StringEquals" ? contains(c.values, local.contexts[probe][c.key]) :
              c.base == "StringNotEquals" ? !contains(c.values, local.contexts[probe][c.key]) :
              contains(local.like_ops, c.base) ? anytrue([for re in c.value_res : can(regex(re, local.contexts[probe][c.key]))]) :
              contains(local.not_like_ops, c.base) ? !anytrue([for re in c.value_res : can(regex(re, local.contexts[probe][c.key]))]) :
              c.base == "Bool" ? contains([for v in c.values : lower(v)], lower(local.contexts[probe][c.key])) :
              c.op == "Null" && try(lower(c.values[0]), "") == "false"
            )
            : (c.if_exists || contains(concat(["StringNotEquals"], local.not_like_ops), c.base) || (c.op == "Null" && try(lower(c.values[0]), "") == "true"))
          )
        ])
      ])
    )
  }
}

output "statements" {
  description = "The rendered statements, normalized: sid, deny, everyone, actions, resources and conditions as 'op key values'."
  value = { for s in local.raw : s.sid => merge({
    deny       = s.deny
    everyone   = s.everyone
    actions    = sort([for a in s.actions : lower(a)])
    resources  = sort(s.resources)
    conditions = sort([for c in s.conditions : "${c.op} ${c.key} ${join(",", sort(c.values))}"])
  }, s.not_action ? { not_actions = sort([for a in s.not_acts : lower(a)]) } : {}) }
}

output "verdicts" {
  description = "Per probe: true refused, false allowed, null not judged."
  value       = local.verdicts
}

output "mismatches" {
  description = "The probes the policy gets wrong, sorted (a null verdict is always wrong)."
  value       = sort([for probe, p in local.probes : probe if local.verdicts[probe] == null ? true : local.verdicts[probe] != p.denied])
}

output "probe_count" {
  value = length(local.probes)
}

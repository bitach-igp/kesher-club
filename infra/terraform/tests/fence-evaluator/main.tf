# TEST ONLY (T-1312): a small model of how AWS evaluates a Deny-only identity policy (the legacy fence on zuz-deploy), used by
# tests/prod-legacy-fence.tftest.hcl to judge the rendering of envs/prod's zuz-prod-legacy-fence, and broken versions of it, against
# fixed probes ({action, resource} with the verdict the policy must give). In the manner of tests/rcp-evaluator; no root uses this
# module and nothing here reaches AWS.
#
# It is a model, not AWS: Action and NotAction are matched case-insensitively and Resource and NotResource case-sensitively, with IAM's
# wildcards (`*` any run of characters, `?` one character) turned into anchored regexes. A statement with a Condition, a Principal or
# anything else the model does not know judges no probe (null), which counts as a mismatch, never as "allowed". A probe is denied when
# some Deny statement matches its action and its resource (NotResource: when no listed pattern matches the resource). Allow statements
# are ignored: the fence is a set of Deny statements, so only an explicit Deny is judged here.
#
# What it cannot see: how AWS builds the resource of a request (several resources in one request, a `*` resource for an account-level
# call), so every probe names the resource AWS evaluates, taken from the Service Authorization Reference. The post-apply probe in
# docs/setup/prod-legacy.md is the check against AWS itself.

terraform {
  required_version = ">= 1.7"
}

variable "policy_json" {
  description = "The rendered fence (what the AWS provider renders from envs/prod's data.aws_iam_policy_document.legacy_fence)."
  type        = string
}

variable "probes" {
  description = "Probes: action, the resource ARN AWS evaluates (`*` for an account-level call) and whether the fence must deny it."
  type = map(object({
    action   = string
    resource = string
    denied   = bool
  }))
}

locals {
  raw = [for s in try(flatten([jsondecode(var.policy_json).Statement]), []) : {
    sid           = try(s.Sid, "")
    deny          = try(s.Effect, "") == "Deny"
    supported     = length(setintersection(keys(s), ["Principal", "NotPrincipal", "Condition"])) == 0 && length(setintersection(keys(s), ["Action", "NotAction"])) == 1 && length(setintersection(keys(s), ["Resource", "NotResource"])) == 1
    not_action    = can(s.NotAction)
    actions       = try(flatten([s.NotAction]), try(flatten([s.Action]), []))
    not_resource  = can(s.NotResource)
    resource_list = try(flatten([s.NotResource]), try(flatten([s.Resource]), []))
  }]

  # IAM's wildcards as anchored regexes (`*` any run, `?` one character, everything else literal).
  statements = [for s in local.raw : {
    sid          = s.sid
    deny         = s.deny
    supported    = s.supported
    not_action   = s.not_action
    not_resource = s.not_resource
    action_res   = [for a in s.actions : "^${replace(replace(replace(lower(a), "/([.+^$(){}|\\[\\]\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$"]
    resource_res = [for r in s.resource_list : "^${replace(replace(replace(r, "/([.+^$(){}|\\[\\]\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$"]
  }]

  # true: some Deny statement matches (refused); false: none does; null: a statement the model cannot judge.
  verdicts = {
    for probe, p in var.probes : probe => (
      anytrue([for s in local.statements : !s.supported]) ? null : anytrue([
        for s in local.statements : s.deny &&
        anytrue([for re in s.action_res : can(regex(re, lower(p.action)))]) != s.not_action &&
        anytrue([for re in s.resource_res : can(regex(re, p.resource))]) != s.not_resource
      ])
    )
  }

  # Which statements refuse each probe (for a failure message and for asserting the statement that catches it).
  refused_by = {
    for probe, p in var.probes : probe => sort([
      for s in local.statements : s.sid if s.supported && s.deny &&
      anytrue([for re in s.action_res : can(regex(re, lower(p.action)))]) != s.not_action &&
      anytrue([for re in s.resource_res : can(regex(re, p.resource))]) != s.not_resource
    ])
  }
}

output "verdicts" {
  description = "Per probe: true refused, false allowed, null not judged."
  value       = local.verdicts
}

output "refused_by" {
  description = "Per probe: the Sids of the Deny statements that refuse it."
  value       = local.refused_by
}

output "mismatches" {
  description = "The probes the policy gets wrong, sorted (a null verdict is always wrong)."
  value       = sort([for probe, p in var.probes : probe if local.verdicts[probe] == null ? true : local.verdicts[probe] != p.denied])
}

output "probe_count" {
  value = length(var.probes)
}

output "policy_size" {
  description = "IAM's size measure of the policy: its characters, white space not counted."
  value       = length(replace(var.policy_json, "/\\s/", ""))
}

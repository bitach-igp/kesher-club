# TEST ONLY (T-1312, extended by T-1313): a small model of how AWS evaluates a Deny-only identity policy (the legacy fence on zuz-deploy), used by
# tests/prod-legacy-fence.tftest.hcl to judge the rendering of envs/prod's zuz-prod-legacy-fence, and broken versions of it, against
# fixed probes ({action, resource} with the verdict the policy must give). In the manner of tests/rcp-evaluator; no root uses this
# module and nothing here reaches AWS.
#
# T-1313 adds conditions: a probe may carry a request context (`context`, key => values, keys case-insensitive, values case-sensitive; a
# key that is not listed is absent from the request) and a statement may carry a Condition made of the operators StringEquals,
# StringNotEquals and Null, with the ForAnyValue:/ForAllValues: set modifiers and the IfExists suffix, evaluated as IAM documents them:
# a key that is absent makes a positive operator false and a negated operator (StringNotEquals) true, IfExists true, ForAllValues true,
# ForAnyValue false, and Null true when its value is "true". Every operator of a statement must hold (they are ANDed). Any other
# operator judges no probe (null).
#
# It is a model, not AWS: Action and NotAction are matched case-insensitively and Resource and NotResource case-sensitively, with IAM's
# wildcards (`*` any run of characters, `?` one character) turned into anchored regexes. A statement with a Principal, or with a condition the model
# does not know, or anything else it does not know, judges no probe (null), which counts as a mismatch, never as "allowed". A probe is denied when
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
  description = "Probes: action, the resource ARN AWS evaluates (`*` for an account-level call), the request context (condition key => values; absent keys are absent from the request) and whether the fence must deny it."
  type = map(object({
    action   = string
    resource = string
    denied   = bool
    context  = optional(map(list(string)), {})
  }))
}

locals {
  raw = [for s in try(flatten([jsondecode(var.policy_json).Statement]), []) : {
    sid           = try(s.Sid, "")
    deny          = try(s.Effect, "") == "Deny"
    shape_ok      = length(setintersection(keys(s), ["Principal", "NotPrincipal"])) == 0 && length(setintersection(keys(s), ["Action", "NotAction"])) == 1 && length(setintersection(keys(s), ["Resource", "NotResource"])) == 1
    not_action    = can(s.NotAction)
    actions       = try(flatten([s.NotAction]), try(flatten([s.Action]), []))
    not_resource  = can(s.NotResource)
    resource_list = try(flatten([s.NotResource]), try(flatten([s.Resource]), []))
    # Condition: operator => { key => value or list of values }, one entry per (operator, key).
    conds = flatten([for op, m in try(s.Condition, {}) : [for k, v in m : { op = lower(op), key = lower(k), values = flatten([v]) }]])
  }]

  # An operator is `[ForAnyValue:|ForAllValues:]Name[IfExists]`; only these names are modelled.
  known_names = ["stringequals", "stringnotequals", "null"]

  # IAM's wildcards as anchored regexes (`*` any run, `?` one character, everything else literal).
  statements = [for s in local.raw : {
    sid          = s.sid
    deny         = s.deny
    not_action   = s.not_action
    not_resource = s.not_resource
    action_res   = [for a in s.actions : "^${replace(replace(replace(lower(a), "/([.+^$(){}|\\[\\]\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$"]
    resource_res = [for r in s.resource_list : "^${replace(replace(replace(r, "/([.+^$(){}|\\[\\]\\\\])/", "\\$1"), "*", ".*"), "?", ".")}$"]
    conds = [for c in s.conds : merge(c, {
      set_mod = startswith(c.op, "foranyvalue:") ? "any" : (startswith(c.op, "forallvalues:") ? "all" : "")
      if_ex   = endswith(c.op, "ifexists")
      name    = trimsuffix(trimprefix(trimprefix(c.op, "foranyvalue:"), "forallvalues:"), "ifexists")
    })]
    shape_ok = s.shape_ok
  }]

  supported = [for s in local.statements : s.shape_ok && alltrue([for c in s.conds : contains(local.known_names, c.name) && (c.name != "null" || (c.set_mod == "" && !c.if_ex && length(c.values) == 1))])]

  # Whether each statement matches each probe: { probe => [bool per statement] } (the model's reading of Action, Resource and Condition).
  matches = {
    for probe, p in var.probes : probe => [
      for i, s in local.statements : s.deny &&
      anytrue([for re in s.action_res : can(regex(re, lower(p.action)))]) != s.not_action &&
      anytrue([for re in s.resource_res : can(regex(re, p.resource))]) != s.not_resource &&
      alltrue([
        for c in s.conds : (
          c.name == "null" ? (lower(c.values[0]) == "true" ? !contains(keys({ for k, v in p.context : lower(k) => v }), c.key) : contains(keys({ for k, v in p.context : lower(k) => v }), c.key)) : (
            !contains(keys({ for k, v in p.context : lower(k) => v }), c.key) ?
            (c.if_ex || c.set_mod == "all" || (c.set_mod == "" && c.name == "stringnotequals")) :
            (
              c.set_mod == "all" ? alltrue([for v in { for k, v in p.context : lower(k) => v }[c.key] : c.name == "stringequals" ? contains(c.values, v) : !contains(c.values, v)]) :
              c.set_mod == "any" ? anytrue([for v in { for k, v in p.context : lower(k) => v }[c.key] : c.name == "stringequals" ? contains(c.values, v) : !contains(c.values, v)]) :
              (c.name == "stringequals" ? anytrue([for v in { for k, v in p.context : lower(k) => v }[c.key] : contains(c.values, v)]) : !anytrue([for v in { for k, v in p.context : lower(k) => v }[c.key] : contains(c.values, v)]))
            )
          )
        )
      ])
    ]
  }

  # true: some Deny statement matches (refused); false: none does; null: a statement the model cannot judge.
  verdicts = {
    for probe, p in var.probes : probe => (anytrue([for ok in local.supported : !ok]) ? null : anytrue(local.matches[probe]))
  }

  # Which statements refuse each probe (for a failure message and for asserting the statement that catches it).
  refused_by = {
    for probe, p in var.probes : probe => sort([for i, s in local.statements : s.sid if local.supported[i] && local.matches[probe][i]])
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

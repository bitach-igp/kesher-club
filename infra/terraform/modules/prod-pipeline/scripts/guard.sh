#!/usr/bin/env bash
# The prod pipeline's guarded-set check (T-1302), run inline in the Deploy build between `init` and `mark`, rendered into the zuz-prod-deploy
# project's inline buildspec like gate.sh and record.sh: the list below changes only when an administrator applies envs/prod-pipeline, never
# from a push (tools/release/deploy/check-plan.sh's list is the revision's, and is staging's).
# Usage: guard.sh <plan.json> (`terraform show -json` of the whole-root plan of envs/prod, made with the full plan's inputs).
# Refuses when that plan would create, update, replace, delete, forget or move a resource that gives the deploy role (zuz-deploy) or the
# break-glass role its reach, or fences it: the roles, their PowerUserAccess and AdministratorAccess attachments, zuz-deploy's IAM scope
# policy (which can write role policies and trust policies on zuz-*, itself and break-glass included), the T-0085 pipeline guard (a Deny
# policy) and the legacy fences (T-1312 inline zuz-prod-legacy-fence; T-1313 tag and service fences and T-1318 send fence, managed policies and
# their attachments; T-1401: the service-role boundary and the two roles that carry it, zuz-prod-backup and the RDS monitoring role, with their policy
# attachments: a deploy that changed them could widen what an exempt role may do). A deploy that changed them would run with the weakened or widened role in the same apply. Nothing is applied and no in-progress
# mark is set. They change only by an operator applying envs/prod by hand, after review. Two checks, at any module depth:
#   1. by address: a guarded type.name, matched on the address and on previous_address (a moved or renamed resource), at any index;
#   2. by target: any aws_iam_* resource whose before or after names one of the two roles (role, roles, name, role_name, or an arn ending in
#      role/<name>), whatever the resource is called, so an attachment or inline policy added under another name is caught. Where the plan cannot
#      say which role (the field is unknown until apply) it refuses, failing closed.
# The addresses and role names are the module's, not the revision's. tools/release/prod-pipeline-scripts.test.mjs checks that every address
# exists in envs/prod and that the role names are the ones declared there, so a rename fails the tests instead of silently unguarding a
# resource. This is a tripwire on the plan, not the control: the control is a self-deny on both roles in envs/prod (follow-up, T-1302).
set -euo pipefail

fail() {
  echo "DEPLOY REFUSED: $*"
  exit 1
}

plan="${1:-}"
[ -n "$plan" ] || fail "usage: guard.sh <plan.json>"
guarded=(
  aws_iam_role.deploy
  aws_iam_role_policy_attachment.deploy_power_user
  aws_iam_role_policy.deploy_iam
  aws_iam_role_policy.deploy_pipeline_guard
  aws_iam_role_policy.deploy_legacy_fence
  aws_iam_policy.deploy_tag_fence
  aws_iam_role_policy_attachment.deploy_tag_fence
  aws_iam_policy.deploy_service_fence
  aws_iam_role_policy_attachment.deploy_service_fence
  aws_iam_policy.deploy_send_fence
  aws_iam_policy.deploy_boundary
  aws_iam_policy.deploy_boundary_guard
  aws_iam_policy.pipeline_boundary
  aws_iam_policy.service_role_boundary
  aws_iam_role.backup
  aws_iam_role_policy_attachment.backup
  aws_iam_role.monitoring
  aws_iam_role_policy_attachment.monitoring
  aws_iam_role_policy_attachment.deploy_boundary_guard
  aws_iam_role_policy_attachment.deploy_send_fence
  aws_iam_role.break_glass
  aws_iam_role_policy_attachment.break_glass
  aws_cloudwatch_event_rule.break_glass_assumed
  aws_cloudwatch_event_target.break_glass_assumed
  aws_cloudwatch_event_rule.access_role_assumed
  aws_cloudwatch_event_target.access_role_assumed
)
guarded_roles=(zuz-deploy zuz-break-glass)
list="$(printf '%s\n' "${guarded[@]}" | jq -R . | jq -sc .)"
role_list="$(printf '%s\n' "${guarded_roles[@]}" | jq -R . | jq -sc .)"
# jq fails (and so does this script) on a missing or unreadable plan: no plan is never "no change".
changed="$(jq -r --argjson guarded "$list" --argjson roles "$role_list" '
  def real: .change.actions | all(. != "no-op" and . != "read");
  def typename: capture("(?<t>[a-z0-9_]+)\\.(?<n>[A-Za-z0-9_-]+)(\\[[^\\]]*\\])?$")? | "\(.t).\(.n)";
  def names($o): [($o // {}) | (.role?, .name?, .role_name?), ((.roles? // [])[]?)] | map(select(type == "string"));
  def arns($o): [($o // {}) | .arn? | select(type == "string")];
  def unk($u): ($u // {}) | [.role?, .roles?, .name?, .role_name?, .arn?] | any(. == true or (type == "array" and any(.[]?; . == true)));
  [.resource_changes[]?
    | select((.mode // "managed") == "managed")
    | . as $rc
    | (if ((.previous_address // .address) != .address) or real then
        ([(.address, .previous_address) | select(. != null) | typename | select(. as $x | $guarded | index($x) != null)] | unique | map("\($rc.address): guarded resource " + .)),
        (if (.type | startswith("aws_iam_")) and real then
           (if (names(.change.before) + names(.change.after) + arns(.change.before) + arns(.change.after)
                | map(ascii_downcase)
                | any(. as $v | $roles | any(ascii_downcase as $r | $v == $r or ($v | endswith("role/" + $r)) or ($v | endswith("/" + $r)))))
            then ["\($rc.address): changes something that names a guarded role"] else [] end),
           (if unk(.change.after_unknown) then ["\($rc.address): which role it applies to is unknown until apply"] else [] end)
         else [] end)
      else [] end)
    | .[]] | join("; ")' "$plan")" || fail "the plan ${plan} is unreadable."
if [ -n "$changed" ]; then
  fail "this deploy would change the guarded set or a guarded role (${changed}). An operator applies envs/prod by hand, after review (docs/setup/prod-pipeline.md); then start the pipeline again."
fi
echo "The plan changes nothing in the guarded set."

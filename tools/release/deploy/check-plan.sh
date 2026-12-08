#!/usr/bin/env bash
# Reads a Terraform plan (as `terraform show -json`). No-op and read actions are never changes. Two modes:
#
# check-plan.sh <plan.json> [module address prefix, default module.migrate.]
#   Fails when the plan changes anything outside one module. The migrate-only plan is the first apply of a deploy, and it must not be
#   able to roll a service.
#
# check-plan.sh --refuse-guarded <plan.json>
#   THE GUARDED SET (T-0076 decision (e), T-0090). Staging's zuz-deploy-record and its policy, zuz-deploy and its policies, and the
#   permissions boundary are created and changed only by an operator apply of envs/staging (-var assume_role_name=
#   OrganizationAccountAccessRole; infra/terraform/README.md), never by a deploy: zuz-deploy is denied every change to itself, to
#   zuz-deploy-record and to the boundary (T-0089, T-0039), so a deploy that tried would fail with AccessDenied halfway through its
#   apply, after the migration. deploy.yml therefore plans the whole root before it marks the deploy in progress and refuses here when
#   that plan would create, update, replace, delete or forget any guarded resource: nothing is applied and no marker is set.
#   A resource is matched by its type and name in the root module, at any index (zuz-deploy-guard has `count`, so its address is
#   aws_iam_role_policy.deploy_guard[0]). tools/release/deploy-workflow.test.mjs checks that every address below exists in
#   infra/terraform/envs/staging, so a rename there fails the tests instead of silently unguarding a resource.
set -euo pipefail

guarded=(
  aws_iam_role.deploy
  aws_iam_role_policy.deploy_iam
  aws_iam_role_policy.deploy_guard
  aws_iam_role_policy_attachment.deploy_power_user
  aws_iam_role.deploy_record
  aws_iam_role_policy.deploy_record
  aws_iam_policy.deploy_boundary
)

if [ "${1:-}" = "--refuse-guarded" ]; then
  plan="${2:?usage: check-plan.sh --refuse-guarded <plan.json>}"
  list="$(printf '%s\n' "${guarded[@]}" | jq -R . | jq -sc .)"
  # jq fails (and so does this script) on a missing or unreadable plan: no plan is never "no change".
  changed="$(jq -r --argjson guarded "$list" '[.resource_changes[]?
    | select(.change.actions | all(. != "no-op" and . != "read"))
    | select((.module_address // "") == "" and (.mode // "managed") == "managed")
    | select("\(.type).\(.name)" as $t | any($guarded[]; . == $t))
    | .address] | join(", ")' "$plan")"
  if [ -n "$changed" ]; then
    echo "::error::This deploy would change the guarded set (${changed}). An operator applies envs/staging first (infra/terraform/README.md); then run this workflow again."
    exit 1
  fi
  echo "The plan changes nothing in the guarded set."
  exit 0
fi

plan="$1"
prefix="${2:-module.migrate.}"
outside="$(jq -r --arg prefix "$prefix" '[.resource_changes[]? | select(.change.actions | all(. != "no-op" and . != "read")) | select(.address | startswith($prefix) | not) | .address] | join(", ")' "$plan")"
if [ -n "$outside" ]; then
  echo "::error::The migrate-only plan also changes: ${outside}. Services must not roll before the migration, so nothing is applied. Apply that change on its own first (infra/terraform/README.md) and run this workflow again."
  exit 1
fi
echo "The plan changes nothing outside ${prefix%.}."

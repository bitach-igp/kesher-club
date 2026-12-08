#!/usr/bin/env bash
# The prod pipeline's guarded-set check (T-1302), run inline in the Deploy build between `init` and `mark`, rendered into the zuz-prod-deploy
# project's inline buildspec like gate.sh and record.sh: the list below changes only when an administrator applies envs/prod-pipeline, never
# from a push (tools/release/deploy/check-plan.sh's list is the revision's, and is staging's).
# Usage: guard.sh <plan.json> (`terraform show -json` of the whole-root plan of envs/prod, made with the full plan's inputs).
# Refuses when that plan would create, update, replace, delete or forget a resource that gives the deploy role (zuz-deploy) its reach or
# fences it: the role, its PowerUserAccess attachment, its IAM scope policy (which can write role policies on zuz-*, itself included) and the
# T-0085 pipeline guard (a Deny policy). A deploy that changed them would run with the weakened or widened role in the same apply. Nothing is
# applied and no in-progress mark is set. They change only by an operator applying envs/prod by hand, after review. A resource is matched by
# type and name in the root module, at any index. tools/release/prod-pipeline-scripts.test.mjs checks that every address exists in
# envs/prod, so a rename there fails the tests instead of silently unguarding a resource.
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
)
list="$(printf '%s\n' "${guarded[@]}" | jq -R . | jq -sc .)"
# jq fails (and so does this script) on a missing or unreadable plan: no plan is never "no change".
changed="$(jq -r --argjson guarded "$list" '[.resource_changes[]?
  | select(.change.actions | all(. != "no-op" and . != "read"))
  | select((.module_address // "") == "" and (.mode // "managed") == "managed")
  | select("\(.type).\(.name)" as $t | any($guarded[]; . == $t))
  | .address] | join(", ")' "$plan")" || fail "the plan ${plan} is unreadable."
if [ -n "$changed" ]; then
  fail "this deploy would change the guarded set (${changed}). An operator applies envs/prod by hand, after review (docs/setup/prod-pipeline.md); then start the pipeline again."
fi
echo "The plan changes nothing in the guarded set."

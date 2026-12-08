#!/usr/bin/env bash
# The deploy job's steps from "read the previous tag" to "record the deployed tag", and the two failure summaries (T-0050, T-0079). One
# script, called twice: by deploy.yml's staging job, and by the prod pipeline's deploy build (T-1302) with ENVIRONMENT=prod. It is split
# into phases because deploy.yml re-assumes its OIDC role between them, with an action a script cannot call:
#   previous, mark, init, migrate-plan, migrate-apply, migrate-run, plan, apply, services, smoke, record, on-failure
# Usage: deploy.sh <phase>. The run order is `previous`, `init`, (deploy.yml's guarded-set check, which plans and so needs `init`), `mark`,
# then the rest as listed above. Run it from the environment's Terraform root (infra/terraform/envs/<env>): `init`, the plans and the applies work there.
# Env (read by every phase): ENVIRONMENT (staging|prod), TAG (sha-<12 hex>), AWS_REGION.
#   previous, mark, record: the `deploy` profile reads the previous tag; writes go through RECORD_PROFILE (default `record` on staging,
#     `deploy` on prod).
#   migrate-run, services: DIGESTS (the release record's images, keyed by repository); GITHUB_RUN_ID (the migrate task's name).
#   smoke, on-failure: PREVIOUS (the previous tag, as `previous` printed it); on-failure also APPLY_OUTCOME (the apply phase's outcome:
#     `skipped` when it never ran).
# Outputs: `previous` appends `value=<tag>` to $GITHUB_OUTPUT when it is set. Summaries go to $GITHUB_STEP_SUMMARY and are also printed, so
# the pipeline's build log has them.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
# shellcheck source=lib.sh
. "$here/lib.sh"

phase="${1:-}"
env_name="${ENVIRONMENT:-}"
tag="${TAG:-}"
if [ "$env_name" != "staging" ] && [ "$env_name" != "prod" ]; then
  echo "::error::ENVIRONMENT must be staging or prod."
  exit 1
fi
if ! [[ "$tag" =~ ^sha-[0-9a-f]{12}$ ]]; then
  echo "::error::TAG must look like sha-0123456789ab."
  exit 1
fi
if [ -z "${RECORD_PROFILE:-}" ]; then
  if [ "$env_name" = "staging" ]; then RECORD_PROFILE=record; else RECORD_PROFILE=deploy; fi
fi
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"

case "$phase" in
  # Read before anything changes: this is the tag to roll back to.
  previous)
    previous="none"
    rc=0
    out="$(ssm_call get-parameter deploy "/zuz/${env_name}/deployed-image-tag")" || rc=$?
    if [ "$rc" -eq 0 ]; then
      previous="$(jq -r '.Parameter.Value' <<<"$out")"
      if ! [[ "$previous" =~ ^sha-[0-9a-f]{12}$ ]]; then
        echo "::warning::The recorded tag is not a release tag; treating it as unknown."
        previous="unknown"
      fi
    elif [ "$rc" -ne 3 ]; then
      echo "::error::Could not read the previously deployed tag."
      exit 1
    fi
    if [ -n "${GITHUB_OUTPUT:-}" ]; then
      echo "value=${previous}" >> "$GITHUB_OUTPUT"
    fi
    echo "Deploying ${tag} to ${env_name}; the previous tag is ${previous}." | tee -a "$summary"
    ;;

  # From here to the end the environment is unsettled. A deploy that dies leaves the mark, and the prod gate refuses staging's record
  # while it stands. The record phase clears it. Staging writes it through zuz-deploy-record, as the record phase does.
  mark)
    aws ssm put-parameter --profile "$RECORD_PROFILE" --name "/zuz/${env_name}/deploy-in-progress" --type String --overwrite --value "$tag" --description "A deploy of this tag to ${env_name} started and has not finished (T-0050)"
    ;;

  # Changes nothing.
  init)
    terraform init -backend-config=backend.hcl
    ;;

  # ORDER, the point of T-0050. The services must not roll before the database is ready, and one `terraform apply` rolls them. So the new
  # migrate image goes in first, alone: a plan limited to module.migrate that is applied before anything else. check-plan.sh refuses a
  # targeted plan that would also change anything outside the module.
  migrate-plan)
    terraform plan -no-color -lock-timeout=10m -target=module.migrate -var "image_tag=${tag}" -out=migrate.tfplan | tee migrate-plan.txt
    {
      echo "### Terraform plan, step 1: the migrate task definition only (${env_name}, ${tag})"
      echo '```'
      head -c 900000 migrate-plan.txt
      echo '```'
    } >> "$summary"
    terraform show -json migrate.tfplan > migrate-plan.json
    bash "$here/check-plan.sh" migrate-plan.json module.migrate.
    ;;

  migrate-apply)
    terraform apply -no-color -lock-timeout=10m migrate.tfplan
    ;;

  # Waits for exit code 0. Anything else (a failed step, a task that never starts, 30 minutes without finishing, a cancelled run) fails
  # the deploy here, the task is stopped, and no service has been touched.
  migrate-run)
    terraform output -json migrate_task > migrate-task.json
    bash "$here/run-migrate.sh" migrate-task.json
    ;;

  # Planned after the targeted apply, so the saved plan is not stale; the services are the only thing left to change.
  plan)
    terraform plan -no-color -lock-timeout=10m -var "image_tag=${tag}" -out=deploy.tfplan | tee deploy-plan.txt
    {
      echo "### Terraform plan, step 2: the whole root (${env_name}, ${tag})"
      echo '```'
      head -c 900000 deploy-plan.txt
      echo '```'
    } >> "$summary"
    ;;

  apply)
    terraform apply -no-color -lock-timeout=10m deploy.tfplan
    ;;

  # The circuit breaker rolls a failed task set back, and a rolled-back service is "stable" again, so stable is not enough:
  # check-services.sh also requires one COMPLETED deployment per service whose task definition runs the record's digests (DIGESTS).
  services)
    cluster="$(terraform output -raw cluster_name)"
    terraform output -json ecs_service_names > ecs-service-names.json
    bash "$here/check-services.sh" "$cluster" ecs-service-names.json
    ;;

  # The documented command that can pass today (docs/setup/deploy.md): not --strict, no --console-url, no --openapi-url. The tag check is
  # given the tag; it skips until the API reports one. Each market's API and JIT; admin, the portal and the public API host once.
  smoke)
    previous="${PREVIOUS:-}"
    hosts="$(terraform output -json hosts)"
    field() {
      jq -er "$1" <<<"$hosts" || { echo "::error::terraform output hosts has no ${1}."; return 1; }
    }
    admin="$(field '.admin')"
    web="$(field '.app')"
    mapfile -t markets < <(jq -r '.markets | keys[]' <<<"$hosts")
    if [ "${#markets[@]}" -eq 0 ]; then
      echo "::error::terraform output hosts lists no market."
      exit 1
    fi
    failed=0
    for market in "${markets[@]}"; do
      api="$(field ".markets.${market}.api")"
      jit="$(field ".markets.${market}.jit")"
      args=(--base-url "https://${api}" --jit-url "https://${jit}" --expected-tag "$tag")
      if [ "$market" = "il" ]; then
        args+=(--admin-url "https://${admin}" --web-url "https://${web}")
      fi
      echo "== smoke ${market}"
      if ! node "$repo/tools/smoke/index.mjs" "${args[@]}"; then
        failed=1
      fi
    done
    # T-1174: the public API host the apps and the token issuer name (an alias of the IL market for phase 1): API only, once.
    apihost="$(field '.api')"
    echo "== smoke ${apihost}"
    if ! node "$repo/tools/smoke/index.mjs" --base-url "https://${apihost}" --expected-tag "$tag"; then
      failed=1
    fi
    if [ "$failed" -ne 0 ]; then
      case "$previous" in
        sha-*) hint="The previous tag was ${previous}: run this workflow with image_tag=${previous} to roll back." ;;
        *) hint="There is no previous tag on record, so there is nothing to roll back to; fix forward with a new tag." ;;
      esac
      echo "::error::The smoke suite failed for ${tag} on ${env_name}. ${hint}"
      exit 1
    fi
    ;;

  # Last, and only after the smoke suite passed: the record the soak gate and the next deploy's rollback hint read. The in-progress mark is
  # cleared after the record, so a crash between the two leaves the environment looking unsettled, never settled by mistake.
  record)
    now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    aws ssm put-parameter --profile "$RECORD_PROFILE" --name "/zuz/${env_name}/deployed-image-tag" --type String --overwrite --value "$tag" --description "Image tag last deployed to ${env_name} by the deploy workflow (T-0050)"
    aws ssm put-parameter --profile "$RECORD_PROFILE" --name "/zuz/${env_name}/deployed-at" --type String --overwrite --value "$now" --description "When ${env_name} last finished a deploy of the tag in deployed-image-tag (UTC)"
    aws ssm delete-parameter --profile "$RECORD_PROFILE" --name "/zuz/${env_name}/deploy-in-progress"
    echo "Deployed ${tag} to ${env_name} at ${now}." | tee -a "$summary"
    ;;

  # Run when an earlier phase failed. Only when the whole-root apply was reached is there anything to roll back.
  on-failure)
    previous="${PREVIOUS:-}"
    if [ "${APPLY_OUTCOME:-skipped}" != "skipped" ]; then
      case "$previous" in
        sha-*) hint="To roll back, run this workflow again with environment \`${env_name}\` and image_tag \`${previous}\`. Migrations are expand-only, so that image runs on the schema the failed deploy migrated." ;;
        *) hint="There is no previous tag on record (\`${previous}\`), so there is nothing to roll back to: fix forward with a new tag." ;;
      esac
      {
        echo "### Deploy of ${tag} to ${env_name} failed after the services were applied"
        echo
        echo "$hint The failed step says whether the services rolled (the circuit breaker may already have rolled them back). The deploy-in-progress mark stays until a deploy succeeds."
      } | tee -a "$summary"
    else
      {
        echo "### Deploy of ${tag} to ${env_name} stopped before the services were applied"
        echo
        echo "No service was rolled, so there is nothing to roll back. If the migrate task ran, the schema is ahead, which the running images tolerate (expand-only). If the run got as far as marking itself in progress, the deploy-in-progress mark stays until a deploy succeeds; a run that stopped earlier (the guarded-set check included) set no mark."
      } | tee -a "$summary"
    fi
    ;;

  *)
    echo "::error::Usage: deploy.sh previous|mark|init|migrate-plan|migrate-apply|migrate-run|plan|apply|services|smoke|record|on-failure"
    exit 2
    ;;
esac

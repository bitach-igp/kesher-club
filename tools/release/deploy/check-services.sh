#!/usr/bin/env bash
# Waits for every ECS service to be stable, then proves each one runs the release. Usage: check-services.sh <cluster>
# <ecs_service_names.json> (`terraform output -json ecs_service_names`). Env: TAG (named in messages), DIGESTS (the release record's
# images JSON, {"admin":"sha256:…","api":…,"console":…,"migrate":…,"worker":…}, T-0088).
# "Stable" is not enough: the deployment circuit breaker rolls a failed task set back, and a rolled-back service is stable again. So each
# service must also have exactly one deployment, COMPLETED, whose task definition runs only images of the form …/zuz/<repo>@sha256:<64 hex>
# with that digest equal to DIGESTS[<repo>]. The key is the REPOSITORY parsed from the image, never the service name: the jit service runs
# zuz/api@<DIGESTS.api>. An image on a tag, on another repository's digest, or on a repository not among the five keys is wrong.
set -euo pipefail
if ! jq -e '(type == "object") and (keys == ["admin", "api", "console", "migrate", "worker"]) and all(.[]; type == "string" and length == 71 and test("^sha256:[0-9a-f]{64}$"))' <<<"${DIGESTS:-}" >/dev/null 2>&1; then
  echo "::error::DIGESTS must be the release record's images: exactly admin, api, console, migrate and worker, each sha256:<64 hex>."
  exit 1
fi
cluster="$1"
mapfile -t services < <(jq -r 'to_entries[] | .value' "$2")
if [ "${#services[@]}" -eq 0 ]; then
  echo "::error::terraform output ecs_service_names is empty."
  exit 1
fi
for service in "${services[@]}"; do
  echo "Waiting for ${service} to be stable."
  aws ecs wait services-stable --profile deploy --cluster "$cluster" --services "$service"
done
failed=0
for service in "${services[@]}"; do
  described="$(aws ecs describe-services --profile deploy --cluster "$cluster" --services "$service" --output json)"
  primary="$(jq -c '[.services[0].deployments[]? | select(.status == "PRIMARY")][0]' <<<"$described")"
  count="$(jq '.services[0].deployments | length' <<<"$described")"
  state="$(jq -r '.rolloutState // "none"' <<<"$primary")"
  definition_arn="$(jq -r '.taskDefinition // empty' <<<"$primary")"
  wrong=0
  images=()
  if [ -z "$definition_arn" ]; then
    wrong=1
  else
    definition="$(aws ecs describe-task-definition --profile deploy --task-definition "$definition_arn" --output json)"
    mapfile -t images < <(jq -r '.taskDefinition.containerDefinitions[].image' <<<"$definition")
    if [ "${#images[@]}" -eq 0 ]; then
      wrong=1
    fi
    for image in "${images[@]}"; do
      if [[ "$image" =~ /zuz/([a-z]+)@(sha256:[0-9a-f]{64})$ ]]; then
        want="$(jq -r --arg repo "${BASH_REMATCH[1]}" 'if has($repo) then .[$repo] else "" end' <<<"$DIGESTS")"
        if [ -z "$want" ] || [ "${BASH_REMATCH[2]}" != "$want" ]; then
          wrong=1
        fi
      else
        wrong=1
      fi
    done
  fi
  if [ "$count" != "1" ] || [ "$state" != "COMPLETED" ] || [ "$wrong" -ne 0 ]; then
    echo "::error::${service}: ${count} deployment(s), rollout ${state}, images ${images[*]:-none}; wanted one COMPLETED deployment on the digests of ${TAG} (the circuit breaker may have rolled it back)."
    failed=1
  else
    echo "${service}: stable on ${TAG} (by digest)."
  fi
done
if [ "$failed" -ne 0 ]; then
  exit 1
fi

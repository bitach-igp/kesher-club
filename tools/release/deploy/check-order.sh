#!/usr/bin/env bash
# Refuses a staging deploy that would put an older commit over a newer one (T-1329).
# Usage: check-order.sh <tag to deploy> <deployed tag>   (tags are sha-<12 hex>; the deployed tag may also be `none` or `unknown`, as
# `deploy.sh previous` prints them). Run in a full-history checkout (fetch-depth: 0), before the in-progress mark, so a refusal changes nothing.
# Env: ALLOW_ROLLBACK (only the exact string `true` counts), ROLLBACK_REASON (10 to 200 printable ASCII characters, one line; untrusted text,
#      read from the environment and never put in a command line or on stdout), GITHUB_ACTOR and GITHUB_STEP_SUMMARY (optional).
# It reads /zuz/staging/deploy-in-progress through the `deploy` profile itself (the region is the job's ambient one: the workload region).
# Passes: no deployed tag (`none`), the same commit, or a deployed commit that is an ancestor of the new one.
# Order refusals (an operator override passes them): the new commit is an ancestor of the deployed one, the two are unrelated, the deployed tag is
# `unknown`, or a deploy that died mid-way (the mark) names a newer commit. Never overridden: a tag that is not one commit, a failed read of the mark.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$here/lib.sh"

new_tag="${1:-}"
deployed_tag="${2:-}"
allow="${ALLOW_ROLLBACK:-false}"
reason="${ROLLBACK_REASON:-}"
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"
actor="${GITHUB_ACTOR:-unknown}"
tag_re='^sha-[0-9a-f]{12}$'

hard=0
soft=()
hard_fail() {
  echo "::error::$1"
  hard=1
}

# resolve <tag>: prints the one full commit the tag's 12 hex characters name, or nothing (no commit, or an ambiguous prefix).
resolve() {
  local hex="${1#sha-}" sha
  sha="$(git rev-parse --verify --quiet "${hex}^{commit}" 2>/dev/null)" || return 0
  # Object names only: rev-parse prefers a ref named like the prefix, so the answer must start with the hex or it is refused.
  if [[ "$sha" =~ ^[0-9a-f]{40}$ ]] && [[ "$sha" == "$hex"* ]]; then printf '%s\n' "$sha"; fi
}

if ! [[ "$new_tag" =~ $tag_re ]]; then
  echo "::error::The tag to deploy must look like sha-0123456789ab."
  exit 1
fi
if [ "$allow" = "true" ]; then
  LC_ALL=C
  if [ "${#reason}" -lt 10 ] || [ "${#reason}" -gt 200 ] || ! [[ "$reason" =~ ^[[:print:]]+$ ]]; then
    echo "::error::allow_rollback needs a rollback_reason of 10 to 200 printable characters on one line."
    exit 1
  fi
else
  allow="false"
fi

new_sha="$(resolve "$new_tag")"
if [ -z "$new_sha" ]; then
  hard_fail "${new_tag} does not name exactly one commit in this checkout (unknown or ambiguous); refusing to deploy it."
fi

# The deployed record.
deployed_sha=""
case "$deployed_tag" in
  none) ;;
  unknown) soft+=("the recorded deployed tag is not a release tag (unknown), so the order of ${new_tag} against it cannot be checked") ;;
  *)
    if ! [[ "$deployed_tag" =~ $tag_re ]]; then
      hard_fail "The deployed tag '${deployed_tag}' is not none, unknown or a release tag."
    else
      deployed_sha="$(resolve "$deployed_tag")"
      if [ -z "$deployed_sha" ]; then
        hard_fail "The deployed tag ${deployed_tag} does not name exactly one commit in this checkout; refusing to deploy ${new_tag} over it."
      fi
    fi
    ;;
esac
if [ -n "$new_sha" ] && [ -n "$deployed_sha" ] && [ "$new_sha" != "$deployed_sha" ] && ! git merge-base --is-ancestor "$deployed_sha" "$new_sha"; then
  if git merge-base --is-ancestor "$new_sha" "$deployed_sha"; then
    soft+=("${new_tag} is an ancestor of the deployed ${deployed_tag}: this would roll staging back")
  else
    soft+=("${new_tag} and the deployed ${deployed_tag} are unrelated commits")
  fi
fi

# A newer deploy that died mid-way leaves its mark; an older tag must not land over its half-rolled services.
rc=0
out="$(ssm_call get-parameter deploy "/zuz/staging/deploy-in-progress")" || rc=$?
if [ "$rc" -ne 0 ] && [ "$rc" -ne 3 ]; then
  hard_fail "Could not read /zuz/staging/deploy-in-progress; refusing to deploy ${new_tag} (this is never overridden)."
elif [ "$rc" -eq 0 ]; then
  mark_tag="$(jq -r '.Parameter.Value' <<<"$out" 2>/dev/null)" || mark_tag=""
  mark_sha=""
  if [[ "$mark_tag" =~ $tag_re ]]; then mark_sha="$(resolve "$mark_tag")"; fi
  if [ -z "$mark_sha" ]; then
    hard_fail "/zuz/staging/deploy-in-progress names '${mark_tag}', which is not one commit in this checkout; refusing to deploy ${new_tag}."
  elif [ -n "$new_sha" ] && [ "$mark_sha" != "$new_sha" ] && git merge-base --is-ancestor "$new_sha" "$mark_sha"; then
    soft+=("a deploy of ${mark_tag}, a newer commit than ${new_tag}, started and did not finish (deploy-in-progress)")
  fi
fi

if [ "$hard" -ne 0 ]; then exit 1; fi
if [ "${#soft[@]}" -eq 0 ]; then
  echo "Order check: ${new_tag} may follow ${deployed_tag}."
  exit 0
fi
if [ "$allow" = "true" ]; then
  printf 'Order check overridden: %s\n' "${soft[@]}"
  printf 'rollback: %s -> %s, by %s: %s\n' "$deployed_tag" "$new_tag" "$actor" "$reason" >> "$summary"
  exit 0
fi
for m in "${soft[@]}"; do
  echo "::error::Refusing to deploy ${new_tag} over ${deployed_tag}: ${m}. To roll back on purpose, run deploy.yml by hand from main with allow_rollback and a rollback_reason (docs/setup/deploy.md, Roll back)."
done
exit 1

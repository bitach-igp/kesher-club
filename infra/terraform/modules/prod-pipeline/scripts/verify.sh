#!/usr/bin/env bash
# The prod pipeline's Verify build (T-0082). T-0096 renders this file into the zuz-prod-verify project's inline buildspec, so it changes
# only when an administrator applies envs/prod-pipeline, never from a push: nothing here is read from the release revision.
#
# Runs in the source clone (the CODEBUILD_CLONE_REF of the proposed commit) and uses it through read-only git alone. It refuses unless:
#   - REVIEW_STATUS_CREATOR is one GitHub login (checked first; no wildcard, no list);
#   - the clone is complete (not shallow), HEAD is CODEBUILD_RESOLVED_SOURCE_VERSION, IMAGE_TAG is sha- plus its first 12 characters,
#     and that commit is reachable from origin/main;
#   - each of the five images (zuz/api, worker, admin, console, migrate) has IMAGE_TAG in the shared registry: ecr:DescribeImages with
#     --registry-id SHARED_ACCOUNT_ID, whose cross-account grant to the verify role is T-1282 (until it is applied this fails closed with
#     AccessDenied; there is no weaker fallback);
#   - prod's record (/zuz/prod/deployed-image-tag, String) names a tag that resolves to exactly one commit in the clone, and that commit
#     is an ancestor of the proposed one (or the proposed one is an ancestor of it: a rollback, an empty range). With no record (first
#     deploy) PROVENANCE_SINCE_COMMIT is required and the range starts there;
#   - every commit of `git rev-list --first-parent <base>..<proposed>`, except those at or before PROVENANCE_SINCE_COMMIT and those listed
#     in PROVENANCE_ACCEPTED_COMMITS, is the merge commit of exactly one merged pull request into main, and the latest autopilot/review
#     status on that pull request's head is `success` and was created by REVIEW_STATUS_CREATOR. Any GitHub REST error fails.
# On success it writes, to the file named by its one argument (created only on success; the buildspec sources it), the exports
# PROD_COMMIT (40 hex, or `none` on a first deploy), PROPOSED_COMMIT, COMPARE_URL, SENSITIVE_PATHS, PROVENANCE and IMAGE_DIGESTS (the five
# digests as compact JSON keyed by app), and prints the five digests.
#
# Env: IMAGE_TAG, CODEBUILD_RESOLVED_SOURCE_VERSION, SHARED_ACCOUNT_ID, GITHUB_REPOSITORY (owner/repo), GITHUB_TOKEN,
# REVIEW_STATUS_CREATOR, optional PROVENANCE_SINCE_COMMIT (40 hex) and PROVENANCE_ACCEPTED_COMMITS (40-hex shas, comma or space separated).
# AWS_REGION (the pipeline's: prod's own records and the replica registry) and SHARED_REGION (club-shared's: the source registry, T-1310; no
# fallback to AWS_REGION). After the five tag lookups it waits, bounded, for the replica in AWS_REGION to hold every digest. AWS credentials are the build role's own: the AWS CLI reads only a config this script writes (region only), with HOME a
# fresh directory, every AWS_ENDPOINT_URL* and AWS_PROFILE unset, so AWS CLI config in the inherited environment (~/.aws,
# AWS_CONFIG_FILE, an endpoint_url or credential_process) cannot answer in AWS's place. It cannot defend against code that ran earlier in
# the same build (PATH, LD_PRELOAD, PYTHONPATH, AWS_CONTAINER_CREDENTIALS_*_URI, AWS_STS_REGIONAL_ENDPOINTS), so the verify buildspec
# (T-0096) must run it before any file of the release revision is executed or sourced, with a fixed PATH set by the buildspec.
# The exports file must be an absolute path outside the clone, and not a symlink; it is written through mktemp in its own directory and
# moved into place, so nothing committed to the revision can redirect the write.
set -euo pipefail
umask 077
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
export HOME="$work/home"
mkdir "$HOME"
export GIT_CONFIG_NOSYSTEM=1
export GIT_CONFIG_GLOBAL=/dev/null GIT_NO_REPLACE_OBJECTS=1 GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0

fail() {
  echo "VERIFY REFUSED: $*"
  exit 1
}

# --- inputs (the review status creator first, before anything else) -------------------------------------------------------------

creator="${REVIEW_STATUS_CREATOR:-}"
login_re='^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\[bot\])?$'
if ! [[ "$creator" =~ $login_re ]]; then
  fail "REVIEW_STATUS_CREATOR must be exactly one GitHub login (the zuz-autopilot App's bot login); it is unset, empty, a wildcard or a list."
fi

g() { git -c core.fsmonitor=false -c core.hooksPath=/dev/null "$@"; }

out="${1:-}"
[ -n "$out" ] || fail "usage: verify.sh <exports-file>"
[[ "$out" == /* ]] || fail "the exports file must be an absolute path."
[ ! -L "$out" ] || fail "the exports file ${out} is a symlink."
[ ! -e "$out" ] || [ -f "$out" ] || fail "the exports file ${out} exists and is not a regular file."
out_dir="$(realpath -e -- "$(dirname -- "$out")")" || fail "the exports file's directory does not exist."
top="$(g rev-parse --show-toplevel)" || fail "not inside the source clone."
top="$(realpath -e -- "$top")"
git_dir="$(realpath -e -- "$(g rev-parse --absolute-git-dir)")" || fail "the source clone has no git directory."
for inside in "$top" "$git_dir"; do
  case "${out_dir}/" in "${inside}/"*) fail "the exports file must be outside the source clone (${inside})." ;; esac
done
out="${out_dir}/$(basename -- "$out")"
rm -f -- "$out"

tag="${IMAGE_TAG:-}"
resolved="${CODEBUILD_RESOLVED_SOURCE_VERSION:-}"
shared="${SHARED_ACCOUNT_ID:-}"
repo="${GITHUB_REPOSITORY:-}"
since="${PROVENANCE_SINCE_COMMIT:-}"
[[ "$tag" =~ ^sha-[0-9a-f]{12}$ ]] || fail "IMAGE_TAG must be sha- and 12 lowercase hex characters."
[[ "$resolved" =~ ^[0-9a-f]{40}$ ]] || fail "CODEBUILD_RESOLVED_SOURCE_VERSION must be a full commit sha."
[[ "$shared" =~ ^[0-9]{12}$ ]] || fail "SHARED_ACCOUNT_ID must be a 12-digit account id."
region="${AWS_REGION:-}"
[[ "$region" =~ ^[a-z]{2}(-[a-z]+)+-[0-9]+$ ]] || fail "AWS_REGION must be a region name."
shared_region="${SHARED_REGION:-}"
[[ "$shared_region" =~ ^[a-z]{2}(-[a-z]+)+-[0-9]+$ ]] || fail "SHARED_REGION (club-shared's region) must be a region name."
[[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || fail "GITHUB_REPOSITORY must be owner/repo."
[[ "${GITHUB_TOKEN:-}" =~ ^[A-Za-z0-9_]+$ ]] || fail "GITHUB_TOKEN is missing or malformed."
[ -z "$since" ] || [[ "$since" =~ ^[0-9a-f]{40}$ ]] || fail "PROVENANCE_SINCE_COMMIT must be a full commit sha."
accepted_raw="${PROVENANCE_ACCEPTED_COMMITS:-}"
# Commas, tabs and newlines become spaces before the split (read -a reads one line and never expands a glob).
read -r -a accepted <<<"${accepted_raw//[,$'\t'$'\n']/ }"
for c in "${accepted[@]}"; do
  [[ "$c" =~ ^[0-9a-f]{40}$ ]] || fail "PROVENANCE_ACCEPTED_COMMITS may hold only full commit shas, comma or space separated."
done

# --- the clone, through read-only git only ---------------------------------------------------------------------------------------

# 0 when $1 is an ancestor of (or equal to) $2, 1 when not; any other git failure stops the build.
is_ancestor() {
  local rc=0
  g merge-base --is-ancestor "$1" "$2" || rc=$?
  case "$rc" in
    0) return 0 ;;
    1) return 1 ;;
    *) fail "git merge-base --is-ancestor $1 $2 failed ($rc)." ;;
  esac
}

[ "$(g rev-parse --is-shallow-repository)" = "false" ] || fail "the source clone is shallow; the provenance range needs full history."
head="$(g rev-parse --verify "HEAD^{commit}")" || fail "the source clone has no HEAD commit."
[ "$head" = "$resolved" ] || fail "the clone's HEAD ($head) is not CODEBUILD_RESOLVED_SOURCE_VERSION ($resolved)."
[ "$tag" = "sha-${resolved:0:12}" ] || fail "IMAGE_TAG $tag does not match the source revision $resolved (expected sha-${resolved:0:12})."
main="$(g rev-parse --verify --quiet "refs/remotes/origin/main^{commit}")" || fail "the clone has no origin/main."
is_ancestor "$resolved" "$main" || fail "$resolved is not reachable from origin/main ($main)."
if [ -n "$since" ]; then
  g cat-file -e "${since}^{commit}" 2>/dev/null || fail "PROVENANCE_SINCE_COMMIT $since is not a commit in the clone."
fi
proposed="$resolved"

# --- an AWS CLI that reads only what this script writes -------------------------------------------------------------------------

while IFS= read -r v; do
  case "$v" in AWS_ENDPOINT_URL*) unset "$v" ;; esac
done < <(compgen -e)
unset AWS_PROFILE AWS_DEFAULT_PROFILE AWS_CA_BUNDLE AWS_DATA_PATH
export AWS_SHARED_CREDENTIALS_FILE="$work/credentials"
export AWS_CONFIG_FILE="$work/config"
printf '[default]\nregion = %s\n' "$region" >"$AWS_CONFIG_FILE"

# --- the five images, by tag, in the shared registry -------------------------------------------------------------------------------

digests='{}'
for app in api worker admin console migrate; do
  err="$(mktemp)"
  rc=0
  answer="$(aws ecr describe-images --region "$shared_region" --registry-id "$shared" --repository-name "zuz/${app}" --image-ids "imageTag=${tag}" --output json 2>"$err")" || rc=$?
  if [ "$rc" -ne 0 ]; then
    if grep -q ImageNotFoundException "$err"; then
      rm -f "$err"
      fail "zuz/${app} has no image tagged ${tag} in the shared registry."
    fi
    cat "$err" >&2
    rm -f "$err"
    fail "could not describe zuz/${app}:${tag} in the shared registry (the verify role's cross-account ecr:DescribeImages is granted by T-1282)."
  fi
  rm -f "$err"
  digest="$(jq -r --arg t "$tag" 'if (.imageDetails | length) == 1 and ((.imageDetails[0].imageTags // []) | index($t)) != null
    then .imageDetails[0].imageDigest else "" end' <<<"$answer" 2>/dev/null)" || digest=""
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "zuz/${app}:${tag} did not describe as exactly one image with a sha256 digest."
  digests="$(jq -c --arg a "$app" --arg d "$digest" '. + {($a): $d}' <<<"$digests")"
  echo "zuz/${app}:${tag} ${digest}"
done
image_digests="$(jq -cS . <<<"$digests")"

# --- the replica holds every digest (T-1310) --------------------------------------------------------------------------------------

# The deploy pulls from club-shared's replica in the pipeline's own region (T-1319), which fills a little after the release pushes to the
# source. Each digest validated above is looked up there by digest, in rounds over the apps still missing, retrying only while the replica
# answers ImageNotFoundException. One budget covers all five apps: at most REPLICA_ATTEMPTS rounds REPLICA_PAUSE seconds apart (about 15
# minutes, well inside the build's timeout). Any other answer (denied, throttled, a malformed or different image) stops the build at once;
# at the end of the budget the build stops naming every digest still missing, so a replica that is not there, or not readable, never lets
# the pipeline reach the approval.
REPLICA_ATTEMPTS=30
REPLICA_PAUSE=30
pending=(api worker admin console migrate)
attempt=0
while [ "${#pending[@]}" -gt 0 ]; do
  attempt=$((attempt + 1))
  still=()
  for app in "${pending[@]}"; do
    digest="$(jq -r --arg a "$app" '.[$a]' <<<"$digests")"
    [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "zuz/${app} has no validated digest to look up in the replica."
    err="$(mktemp)"
    rc=0
    answer="$(aws ecr describe-images --region "$region" --registry-id "$shared" --repository-name "zuz/${app}" --image-ids "imageDigest=${digest}" --output json 2>"$err")" || rc=$?
    if [ "$rc" -eq 0 ]; then
      rm -f "$err"
      found="$(jq -r 'if (.imageDetails | length) == 1 then .imageDetails[0].imageDigest else "" end' <<<"$answer" 2>/dev/null)" || found=""
      [ "$found" = "$digest" ] || fail "the replica answered for zuz/${app}@${digest} with something else."
      echo "replica zuz/${app}@${digest}"
    elif grep -q ImageNotFoundException "$err"; then
      rm -f "$err"
      still+=("$app")
    else
      cat "$err" >&2
      rm -f "$err"
      fail "could not describe zuz/${app}@${digest} in the replica registry (the verify role needs ecr:DescribeImages on it)."
    fi
  done
  pending=("${still[@]+"${still[@]}"}")
  [ "${#pending[@]}" -eq 0 ] && break
  if [ "$attempt" -ge "$REPLICA_ATTEMPTS" ]; then
    missing=""
    for app in "${pending[@]}"; do missing="${missing} zuz/${app}@$(jq -r --arg a "$app" '.[$a]' <<<"$digests")"; done
    fail "the replica registry does not hold${missing} after ${REPLICA_ATTEMPTS} attempts."
  fi
  sleep "$REPLICA_PAUSE"
done

# --- the commit prod runs ----------------------------------------------------------------------------------------------------------

prod_param=/zuz/prod/deployed-image-tag
err="$(mktemp)"
rc=0
record="$(aws ssm get-parameter --name "$prod_param" --output json 2>"$err")" || rc=$?
prod_commit=""
if [ "$rc" -eq 0 ]; then
  rm -f "$err"
  type="$(jq -r '.Parameter.Type // ""' <<<"$record" 2>/dev/null)" || fail "prod's record ${prod_param} is not valid JSON."
  [ "$type" = "String" ] || fail "prod's record ${prod_param} is of type '${type}', not String."
  prod_tag="$(jq -r '.Parameter.Value // ""' <<<"$record")"
  [[ "$prod_tag" =~ ^sha-[0-9a-f]{12}$ ]] || fail "prod's record ${prod_param} holds '${prod_tag}', not a sha- tag."
  matches=()
  while IFS= read -r object; do
    [ -n "$object" ] || continue
    if [ "$(g cat-file -t "$object")" = "commit" ]; then matches+=("$object"); fi
  done < <(g rev-parse --disambiguate="${prod_tag#sha-}" 2>/dev/null || true)
  [ "${#matches[@]}" -eq 1 ] || fail "prod's tag ${prod_tag} resolves to ${#matches[@]} commits in the clone, not exactly one."
  prod_commit="${matches[0]}"
elif grep -q ParameterNotFound "$err"; then
  rm -f "$err"
else
  cat "$err" >&2
  rm -f "$err"
  fail "could not read prod's record ${prod_param}."
fi

if [ -n "$prod_commit" ]; then
  base="$prod_commit"
  if is_ancestor "$prod_commit" "$proposed"; then
    mode=forward
  elif is_ancestor "$proposed" "$prod_commit"; then
    mode=rollback
  else
    fail "prod's commit ${prod_commit} is neither an ancestor nor a descendant of ${proposed}."
  fi
else
  [ -n "$since" ] || fail "prod has no record (first deploy): PROVENANCE_SINCE_COMMIT is required and the range starts there."
  is_ancestor "$since" "$proposed" || fail "PROVENANCE_SINCE_COMMIT ${since} is not an ancestor of ${proposed}."
  base="$since"
  mode=forward
  prod_commit=none
fi

# --- provenance: every commit through a reviewed pull request ----------------------------------------------------------------------

# gh_get <path>: the JSON body of a 200 answer from the GitHub REST API; anything else stops the build (it runs in a command
# substitution, so it reports on stderr and the caller's assignment fails under set -e). The token goes to curl on stdin, never argv.
gh_get() {
  local body code rc=0
  body="$(mktemp)"
  code="$(printf 'header = "Authorization: Bearer %s"\n' "$GITHUB_TOKEN" |
    curl -sS --proto =https --max-time 30 --retry 3 -K - -H 'Accept: application/vnd.github+json' -H 'X-GitHub-Api-Version: 2022-11-28' \
      -o "$body" -w '%{http_code}' "https://api.github.com$1")" || rc=$?
  if [ "$rc" -ne 0 ] || [ "$code" != "200" ]; then
    rm -f "$body"
    echo "VERIFY REFUSED: GitHub REST GET $1 failed (curl ${rc}, HTTP ${code:-none})." >&2
    exit 1
  fi
  if ! jq -e 'type == "array"' "$body" >/dev/null 2>&1; then
    rm -f "$body"
    echo "VERIFY REFUSED: GitHub REST GET $1 did not answer a JSON list." >&2
    exit 1
  fi
  cat "$body"
  rm -f "$body"
}

check_commit() {
  local c="$1" prs pr number pr_head statuses latest state login
  prs="$(gh_get "/repos/${repo}/commits/${c}/pulls?per_page=100")"
  pr="$(jq -c --arg c "$c" '[.[] | select(.merged_at != null and .base.ref == "main" and .merge_commit_sha == $c)]' <<<"$prs")"
  [ "$(jq length <<<"$pr")" -eq 1 ] || fail "commit ${c} has no merged pull request into main whose merge commit it is (a direct push?)."
  number="$(jq -r '.[0].number' <<<"$pr")"
  pr_head="$(jq -r '.[0].head.sha // ""' <<<"$pr")"
  [[ "$pr_head" =~ ^[0-9a-f]{40}$ ]] || fail "pull request #${number} (commit ${c}) has no head sha."
  statuses="$(gh_get "/repos/${repo}/commits/${pr_head}/statuses?per_page=100")"
  # GitHub lists a ref's statuses newest first; the first autopilot/review is the latest.
  latest="$(jq -c '[.[] | select(.context == "autopilot/review")] | first // empty' <<<"$statuses")"
  if [ -z "$latest" ]; then
    if [ "$(jq length <<<"$statuses")" -ge 100 ]; then
      fail "pull request #${number}'s head ${pr_head} has 100 or more statuses and no autopilot/review among the newest 100."
    fi
    fail "pull request #${number} (commit ${c}) has no autopilot/review status on its head ${pr_head}."
  fi
  state="$(jq -r '.state // ""' <<<"$latest")"
  login="$(jq -r '.creator.login // ""' <<<"$latest")"
  [ "$state" = "success" ] || fail "the latest autopilot/review on pull request #${number} (head ${pr_head}) is ${state}, not success."
  [ "$login" = "$creator" ] || fail "the latest autopilot/review on pull request #${number} (head ${pr_head}) was created by ${login}, not ${creator}."
  echo "${c}: pull request #${number}, autopilot/review success by ${login}"
}

if [ "$mode" = rollback ]; then
  provenance="rollback: ${proposed} is an ancestor of prod's ${prod_commit}; no new commits"
  echo "$provenance"
else
  commits="$(g rev-list --first-parent "${base}..${proposed}")"
  total=0 reviewed=0 excepted=0 before=0
  while IFS= read -r c; do
    [ -n "$c" ] || continue
    total=$((total + 1))
    if [ -n "$since" ] && is_ancestor "$c" "$since"; then
      before=$((before + 1))
      echo "${c}: at or before PROVENANCE_SINCE_COMMIT, not checked"
      continue
    fi
    listed=0
    for a in "${accepted[@]}"; do [ "$a" = "$c" ] && listed=1; done
    if [ "$listed" -eq 1 ]; then
      excepted=$((excepted + 1))
      echo "${c}: in PROVENANCE_ACCEPTED_COMMITS, not checked"
      continue
    fi
    check_commit "$c"
    reviewed=$((reviewed + 1))
  done <<<"$commits"
  if [ "$reviewed" -eq "$total" ]; then
    provenance="${total} commits, all via reviewed pull requests"
  else
    provenance="${total} commits: ${reviewed} via reviewed pull requests, ${excepted} in PROVENANCE_ACCEPTED_COMMITS, ${before} at or before PROVENANCE_SINCE_COMMIT"
  fi
fi

# --- what the approval shows -------------------------------------------------------------------------------------------------------

changed="$(mktemp)"
g diff --no-ext-diff --no-textconv --no-renames --name-only -z "$base" "$proposed" >"$changed" || fail "git diff ${base} ${proposed} failed."
sensitive=""
for a in infra/ tools/release/ tools/smoke/ .github/ db/migrations/; do
  while IFS= read -r -d '' f; do
    if [[ "$f" == "$a"* ]]; then
      sensitive="${sensitive:+$sensitive }$a"
      break
    fi
  done <"$changed"
done
rm -f "$changed"
sensitive="${sensitive:-none}"
compare="https://github.com/${repo}/compare/${base}...${proposed}"

tmp="$(mktemp -- "${out_dir}/.verify-exports.XXXXXX")"
q() { printf "'%s'" "${1//\'/\'\\\'\'}"; }
{
  echo "export PROD_COMMIT=$(q "$prod_commit")"
  echo "export PROPOSED_COMMIT=$(q "$proposed")"
  echo "export COMPARE_URL=$(q "$compare")"
  echo "export SENSITIVE_PATHS=$(q "$sensitive")"
  echo "export PROVENANCE=$(q "$provenance")"
  echo "export IMAGE_DIGESTS=$(q "$image_digests")"
} >"$tmp"
mv -fT -- "$tmp" "$out"
echo "PROD_COMMIT=${prod_commit} PROPOSED_COMMIT=${proposed}"
echo "COMPARE_URL=${compare}"
echo "SENSITIVE_PATHS=${sensitive}"
echo "PROVENANCE=${provenance}"
echo "IMAGE_DIGESTS=${image_digests}"

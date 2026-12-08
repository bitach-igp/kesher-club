#!/usr/bin/env bash
# The prod pipeline's soak gate (T-0082), run first in the Deploy build. T-0096 renders this file into the zuz-prod-deploy project's inline
# buildspec, so it changes only when an administrator applies envs/prod-pipeline, never from a push. It is the rule of
# tools/release/deploy/prod-gate.sh (T-0050), self-contained (it sources nothing), with a wait mode and a final check that prod has not
# moved since Verify diffed from it:
#   - a tag in the history of prod's own deployed-image-tag parameter (String entries) is a rollback and needs no soak;
#   - otherwise staging has no deploy-in-progress marker, staging's deployed-image-tag record names this tag, and that record was last
#     written at least MIN_AGE seconds ago. Staging's record and marker must be of type String (T-0089): a SecureString value would come
#     back encrypted, so any other type fails closed instead of being misread;
#   - with WAIT_FOR_SOAK=1 and age the only failing condition, it sleeps for the remainder (never more than MIN_AGE), then reads staging
#     again and requires the same record (value and LastModifiedDate) and still no marker. Staging on another tag, or unsettled, fails at
#     once: an approved but stale proposal never ships an old tag;
#   - before passing, it reads prod's record again and fails unless it still names PROD_COMMIT's tag (PROD_COMMIT=none, a first deploy:
#     unless prod still has no record). Prod moved since the diff was reviewed means the approval is stale.
# Any failure to read a parameter other than ParameterNotFound fails the gate.
# Env: IMAGE_TAG, PROD_COMMIT (40 hex or none, Verify's export), STAGING_ACCOUNT_ID, PROD_ACCOUNT_ID; optional MIN_AGE (seconds, default
# 3600) and WAIT_FOR_SOAK (1 or unset). Profiles: `staging` (reads staging) and `deploy` (reads prod), which must be written by the
# pipeline's own buildspec; each must answer as its account, or the gate fails.
set -euo pipefail

fail() {
  echo "GATE REFUSED: $*"
  exit 1
}

tag="${IMAGE_TAG:-}"
prod_commit="${PROD_COMMIT:-}"
min_age="${MIN_AGE:-3600}"
wait_for_soak="${WAIT_FOR_SOAK:-}"
[[ "$tag" =~ ^sha-[0-9a-f]{12}$ ]] || fail "IMAGE_TAG must be sha- and 12 lowercase hex characters."
[[ "$prod_commit" =~ ^([0-9a-f]{40}|none)$ ]] || fail "PROD_COMMIT must be Verify's full commit sha or none."
[[ "$min_age" =~ ^[1-9][0-9]*$ ]] || fail "MIN_AGE must be a positive number of seconds."
case "$wait_for_soak" in "" | 0 | 1) ;; *) fail "WAIT_FOR_SOAK must be 1, 0 or unset." ;; esac
[[ "${STAGING_ACCOUNT_ID:-}" =~ ^[0-9]{12}$ ]] || fail "STAGING_ACCOUNT_ID must be a 12-digit account id."
[[ "${PROD_ACCOUNT_ID:-}" =~ ^[0-9]{12}$ ]] || fail "PROD_ACCOUNT_ID must be a 12-digit account id."

# ssm_call <get-parameter|get-parameter-history> <profile> <name>: the JSON answer on stdout and 0; 3 for ParameterNotFound (and nothing
# else); 1 for every other failure, after copying the CLI's message to stderr.
ssm_call() {
  local sub="$1" profile="$2" name="$3" err out rc=0
  err="$(mktemp)"
  out="$(aws ssm "$sub" --profile "$profile" --name "$name" --output json 2>"$err")" || rc=$?
  if [ "$rc" -eq 0 ]; then
    rm -f "$err"
    printf '%s\n' "$out"
    return 0
  fi
  if grep -q ParameterNotFound "$err"; then
    rm -f "$err"
    return 3
  fi
  cat "$err" >&2
  rm -f "$err"
  return 1
}

check_account() {
  local profile="$1" expected="$2" answer
  answer="$(aws sts get-caller-identity --profile "$profile" --output json)" || fail "could not identify the ${profile} profile."
  [ "$(jq -r '.Account // ""' <<<"$answer")" = "$expected" ] || fail "the ${profile} profile does not answer as account ${expected}."
}
check_account staging "$STAGING_ACCOUNT_ID"
check_account deploy "$PROD_ACCOUNT_ID"

prod_param=/zuz/prod/deployed-image-tag
staging_record_param=/zuz/staging/deployed-image-tag
staging_marker_param=/zuz/staging/deploy-in-progress

# Passes only if prod's record still names what Verify diffed from.
pass_if_prod_unmoved() {
  local rc=0 record type value
  record="$(ssm_call get-parameter deploy "$prod_param")" || rc=$?
  if [ "$prod_commit" = none ]; then
    [ "$rc" -eq 3 ] || fail "Verify saw no prod record (first deploy), but ${prod_param} can now be read or fails to read; prod moved since the diff was reviewed. Start the pipeline again."
  else
    [ "$rc" -ne 3 ] || fail "prod's record ${prod_param} no longer exists; Verify diffed from ${prod_commit}. Start the pipeline again."
    [ "$rc" -eq 0 ] || fail "could not read prod's record ${prod_param}."
    type="$(jq -r '.Parameter.Type // ""' <<<"$record")"
    value="$(jq -r '.Parameter.Value // ""' <<<"$record")"
    [ "$type" = "String" ] || fail "prod's record ${prod_param} is of type '${type}', not String."
    [ "$value" = "sha-${prod_commit:0:12}" ] || fail "prod's record no longer names sha-${prod_commit:0:12} (it names ${value}): prod moved since the diff was reviewed. Start the pipeline again."
  fi
  echo "$1"
  exit 0
}

# --- rollback: a tag prod has run before -------------------------------------------------------------------------------------------

rc=0
history="$(ssm_call get-parameter-history deploy "$prod_param")" || rc=$?
if [ "$rc" -eq 0 ]; then
  if jq -e --arg tag "$tag" '.Parameters | map(select(.Type == "String") | .Value) | index($tag) != null' <<<"$history" >/dev/null; then
    pass_if_prod_unmoved "${tag} was deployed to prod before, so this is a rollback; the staging soak does not apply."
  fi
elif [ "$rc" -ne 3 ]; then
  fail "could not read prod's deployed-image-tag history."
fi

# --- the soak on staging -----------------------------------------------------------------------------------------------------------

# read_staging: fails unless there is no marker and the record is a String naming this tag; sets record_modified and age.
read_staging() {
  local rc=0 marker record type
  marker="$(ssm_call get-parameter staging "$staging_marker_param")" || rc=$?
  if [ "$rc" -eq 0 ]; then
    type="$(jq -r '.Parameter.Type // ""' <<<"$marker")"
    [ "$type" = "String" ] || fail "staging's deploy-in-progress marker is of type '${type}', not String."
    fail "a deploy of $(jq -r '.Parameter.Value' <<<"$marker") to staging started and has not finished (or failed). Staging's state is unsettled."
  elif [ "$rc" -ne 3 ]; then
    fail "could not read staging's deploy-in-progress marker."
  fi
  rc=0
  record="$(ssm_call get-parameter staging "$staging_record_param")" || rc=$?
  if [ "$rc" -eq 3 ]; then
    fail "staging has no deployed-image-tag record. Deploy ${tag} to staging first."
  elif [ "$rc" -ne 0 ]; then
    fail "could not read staging's deployed-image-tag record."
  fi
  type="$(jq -r '.Parameter.Type // ""' <<<"$record")"
  [ "$type" = "String" ] || fail "staging's deployed-image-tag record is of type '${type}', not String."
  staging_tag="$(jq -r '.Parameter.Value // ""' <<<"$record")"
  [ "$staging_tag" = "$tag" ] || fail "Staging runs ${staging_tag}, not ${tag}. A proposal of an older tag never ships."
  record_modified="$(jq -r '.Parameter.LastModifiedDate // ""' <<<"$record")"
  local epoch
  if [[ "$record_modified" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
    epoch="${record_modified%%.*}"
  else
    epoch="$(date -u -d "$record_modified" +%s)" || fail "staging's record has an unreadable LastModifiedDate."
  fi
  age=$(($(date -u +%s) - epoch))
}

record_modified=""
age=0
read_staging
if [ "$age" -ge "$min_age" ]; then
  pass_if_prod_unmoved "Staging has run ${tag} for ${age} seconds (at least ${min_age}); prod may take it."
fi
if [ "$wait_for_soak" != 1 ]; then
  fail "Staging has run ${tag} for ${age} seconds; prod needs ${min_age}. Try again later."
fi
remainder=$((min_age - age))
[ "$remainder" -le "$min_age" ] || fail "staging's record is dated in the future (${record_modified}); not waiting."
first_modified="$record_modified"
echo "Staging has run ${tag} for ${age} seconds; waiting ${remainder} more seconds for the ${min_age}-second soak."
sleep "$remainder"
read_staging
[ "$record_modified" = "$first_modified" ] || fail "staging's record was rewritten during the wait (${first_modified} -> ${record_modified})."
pass_if_prod_unmoved "Staging has run ${tag} for ${min_age} seconds; prod may take it."

#!/usr/bin/env bash
# Read-only audit of the prod account's legacy systems (T-1316), run BEFORE an account-wide control is switched on in a shared account:
# the region guardrail SCP (envs/shared, attach_region_scp_to_prod) or the S3 account public-access block (envs/prod,
# manage_account_public_access_block). The procedure is docs/setup/prod-legacy.md.
#
# Usage: legacy-account-audit.sh --allowed-regions <region,region,...> [--strict] [--report]
#   --allowed-regions  the SCP's allow-list (envs/shared allowed_regions). Required: no region is written into this script.
#   --strict           warnings (IAM rows) fail the run too
#   --report           print the rows and exit 0 whatever they say (a read error still exits 2)
#
# Credentials: read-only ones in the prod account (the ReadOnlyAccess managed policy is enough). Nothing here writes: every AWS call goes
# through aws_ro, which refuses any subcommand that does not start with describe-, list-, get- or simulate-.
# Needs the AWS CLI and jq.
#
# Output: one tab-separated row per finding on stdout: LEVEL, CHECK, WHERE, RESOURCE, DETAIL.
#   FAIL region         (a) a resource of a covered type lives in a region outside the allow-list (the SCP would deny its changes)
#   FAIL trail          (b) a CloudTrail trail that is not the organization trail (the SCP would freeze it)
#   FAIL public-access  (c) the account public-access block is not fully on and a bucket has a public policy, ACL or access point
#   WARN acls-enabled   (c) with the account block not fully on: a bucket whose ACLs are enabled (ObjectOwnership is not BucketOwnerEnforced). The
#                       block's ignore_public_acls would also cut public-read OBJECT ACLs, which this audit cannot see: check those by hand.
#   INFO account-block  the account block as it is now (none, partial or fully on), so the owner can record it before any change
#   WARN iam-write      (d) a user, group or role that holds IAM write rights, and whether it could change OrganizationAccountAccessRole
#                       today (before the SCP binds; T-1306's ProtectOrganizationAccessRole removes that path). Always listed.
# INFO rows are not findings. Exit: 0 no FAIL row (WARN rows alone pass); 1 a FAIL row, or any row with --strict; 2 usage or read error.
set -euo pipefail

ALLOWED=""
STRICT=0
REPORT=0
IAM_WRITE_ACTIONS=(iam:CreateRole iam:UpdateAssumeRolePolicy iam:PutRolePolicy iam:AttachRolePolicy iam:CreatePolicyVersion iam:CreateUser iam:CreateAccessKey)
OAAR_ACTIONS=(iam:UpdateAssumeRolePolicy iam:PutRolePolicy iam:AttachRolePolicy iam:DeleteRole iam:DeleteRolePolicy iam:DetachRolePolicy)
OAAR_NAME="OrganizationAccountAccessRole"

usage() {
  echo "usage: $0 --allowed-regions <region,region,...> [--strict] [--report]" >&2
  exit 2
}

while [ $# -gt 0 ]; do
  case "$1" in
    --allowed-regions) [ $# -ge 2 ] || usage; ALLOWED="$2"; shift 2 ;;
    --strict) STRICT=1; shift ;;
    --report) REPORT=1; shift ;;
    *) usage ;;
  esac
done
[ -n "$ALLOWED" ] || { echo "legacy-account-audit: --allowed-regions is required" >&2; usage; }
command -v aws >/dev/null 2>&1 || { echo "legacy-account-audit: the AWS CLI is not installed" >&2; exit 2; }
command -v jq >/dev/null 2>&1 || { echo "legacy-account-audit: jq is not installed" >&2; exit 2; }

IFS=',' read -r -a RAW_LIST <<<"$ALLOWED"
ALLOWED_LIST=()
for r in "${RAW_LIST[@]}"; do
  r="${r#"${r%%[![:space:]]*}"}"
  r="${r%"${r##*[![:space:]]}"}"
  [[ "$r" =~ ^[a-z]{2}(-[a-z]+)+-[0-9]+$ ]] || { echo "legacy-account-audit: not a region name: '$r' (--allowed-regions takes a comma-separated list such as the SCP's allowed_regions)" >&2; exit 2; }
  ALLOWED_LIST+=("$r")
done
HOME_REGION="${ALLOWED_LIST[0]}" # global services are called through the first allowed region

is_allowed() {
  local r
  for r in "${ALLOWED_LIST[@]}"; do [ "$r" = "$1" ] && return 0; done
  return 1
}

# The only door to AWS. Read verbs only; anything else is a bug in this script and stops it.
# aws_ro <service> <subcommand> [args...]: JSON on stdout. On failure, the CLI's message goes to stderr and the status is 2.
aws_ro() {
  case "${2:-}" in
    describe-* | list-* | get-* | simulate-*) ;;
    *) echo "legacy-account-audit: refusing non read-only call: ${1:-} ${2:-}" >&2; return 2 ;;
  esac
  local err out
  err="$(mktemp)"
  if out="$(aws "$@" --output json --no-cli-pager 2>"$err")"; then
    rm -f "$err"
    printf '%s' "$out"
    return 0
  fi
  echo "legacy-account-audit: read error: aws $1 $2 failed: $(tr '\n' ' ' <"$err")" >&2
  rm -f "$err"
  return 2
}

# Like aws_ro, but an error whose text matches $1 (a named "nothing is configured" answer) is answered with {} instead of failing.
aws_ro_or_empty() {
  local pattern="$1"
  shift
  local err out
  err="$(mktemp)"
  case "${2:-}" in
    describe-* | list-* | get-* | simulate-*) ;;
    *) echo "legacy-account-audit: refusing non read-only call: ${1:-} ${2:-}" >&2; rm -f "$err"; return 2 ;;
  esac
  if out="$(aws "$@" --output json --no-cli-pager 2>"$err")"; then
    rm -f "$err"
    printf '%s' "$out"
    return 0
  fi
  if grep -q "$pattern" "$err"; then
    rm -f "$err"
    echo '{}'
    return 0
  fi
  echo "legacy-account-audit: read error: aws $1 $2 failed: $(tr '\n' ' ' <"$err")" >&2
  rm -f "$err"
  return 2
}

FAILS=0
WARNS=0
row() { # level check where resource detail
  printf '%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" "$5"
  case "$1" in FAIL) FAILS=$((FAILS + 1)) ;; WARN) WARNS=$((WARNS + 1)) ;; esac
}

# jq_true <filter> <json>: status 0 when the filter yields true, 1 when false, and the script stops with 2 when jq itself fails (bad JSON).
jq_true() {
  local rc=0
  jq -e "$1" <<<"$2" >/dev/null 2>&1 || rc=$?
  case "$rc" in
    0) return 0 ;;
    1 | 4) return 1 ;;
    *) echo "legacy-account-audit: read error: could not parse an AWS answer (jq exit ${rc})" >&2; exit 2 ;;
  esac
}

# emit_ids <check> <where> <label> <jq expr yielding ids> <json> <detail>: one FAIL row per id. A jq failure stops the run (exit 2).
emit_ids() {
  local ids id
  ids="$(jq -r "$4" <<<"$5")" || exit 2
  while IFS= read -r id; do
    [ -n "$id" ] && row FAIL "$1" "$2" "$3 $id" "$6"
  done <<<"$ids"
  return 0
}

identity="$(aws_ro sts get-caller-identity --region "$HOME_REGION")" || exit 2
account="$(jq -r '.Account' <<<"$identity")" || exit 2
partition="$(jq -r '.Arn | split(":")[1]' <<<"$identity")" || exit 2
[ -n "$account" ] && [ "$account" != null ] || { echo "legacy-account-audit: no account id in the caller identity" >&2; exit 2; }

regions_json="$(aws_ro ec2 describe-regions --region "$HOME_REGION")" || exit 2
enabled_list="$(jq -r '.Regions[].RegionName' <<<"$regions_json")" || exit 2
mapfile -t ENABLED <<<"$enabled_list"
[ -n "${ENABLED[0]:-}" ] || { echo "legacy-account-audit: no enabled regions came back from ec2 describe-regions" >&2; exit 2; }

# ---- (a) resources outside the allowed regions ------------------------------------------------------------------------------------------
for region in "${ENABLED[@]}"; do
  is_allowed "$region" && continue
  out="$(aws_ro ec2 describe-instances --region "$region")" || exit 2
  emit_ids region "$region" "ec2 instance" '.Reservations[]?.Instances[]?.InstanceId' "$out" "outside the allowed regions"
  out="$(aws_ro lambda list-functions --region "$region")" || exit 2
  emit_ids region "$region" "lambda function" '.Functions[]?.FunctionName' "$out" "outside the allowed regions"
  out="$(aws_ro rds describe-db-instances --region "$region")" || exit 2
  emit_ids region "$region" "rds instance" '.DBInstances[]?.DBInstanceIdentifier' "$out" "outside the allowed regions"
  out="$(aws_ro opensearch list-domain-names --region "$region")" || exit 2
  emit_ids region "$region" "opensearch domain" '.DomainNames[]?.DomainName' "$out" "outside the allowed regions (Elasticsearch domains are listed here too)"
  out="$(aws_ro sesv2 list-email-identities --region "$region")" || exit 2
  emit_ids region "$region" "ses identity" '.EmailIdentities[]?.IdentityName' "$out" "outside the allowed regions"
  out="$(aws_ro pinpoint-sms-voice-v2 describe-phone-numbers --region "$region")" || exit 2
  emit_ids region "$region" "end user messaging number" '.PhoneNumbers[]?.PhoneNumberId' "$out" "outside the allowed regions"
done

buckets_json="$(aws_ro s3api list-buckets --region "$HOME_REGION")" || exit 2
bucket_list="$(jq -r '.Buckets[]?.Name' <<<"$buckets_json")" || exit 2
mapfile -t BUCKETS <<<"$bucket_list"
for bucket in "${BUCKETS[@]}"; do
  [ -n "$bucket" ] || continue
  loc="$(aws_ro s3api get-bucket-location --bucket "$bucket" --region "$HOME_REGION")" || exit 2
  # GetBucketLocation answers null for us-east-1 and the legacy name EU for eu-west-1.
  bregion="$(jq -r '.LocationConstraint // "us-east-1" | if . == "" then "us-east-1" elif . == "EU" then "eu-west-1" else . end' <<<"$loc")" || exit 2
  is_allowed "$bregion" || row FAIL region "$bregion" "s3 bucket $bucket" "outside the allowed regions"
done

# ---- (b) trails that are not the organization trail -----------------------------------------------------------------------------------
trails=""
for region in "${ENABLED[@]}"; do
  out="$(aws_ro cloudtrail describe-trails --region "$region")" || exit 2
  t="$(jq -r '.trailList[]? | select(.IsOrganizationTrail != true) | [.TrailARN, .Name, (.HomeRegion // "-")] | @tsv' <<<"$out")" || exit 2
  trails+="$t"$'\n'
done
while IFS=$'\t' read -r arn name home; do
  [ -n "$arn" ] || continue
  row FAIL trail "$home" "trail $name" "not the organization trail: the SCP's trail protection would freeze it ($arn)"
done <<<"$(printf '%s' "$trails" | sort -u)"

# ---- (c) the account public-access block versus public buckets -------------------------------------------------------------------------
pab="$(aws_ro_or_empty NoSuchPublicAccessBlockConfiguration s3control get-public-access-block --account-id "$account" --region "$HOME_REGION")" || exit 2
state="$(jq -r 'if .PublicAccessBlockConfiguration == null then "none: no account-level block is set (record this before changing it)"
  else .PublicAccessBlockConfiguration as $c | "present: BlockPublicAcls=\($c.BlockPublicAcls) IgnorePublicAcls=\($c.IgnorePublicAcls) BlockPublicPolicy=\($c.BlockPublicPolicy) RestrictPublicBuckets=\($c.RestrictPublicBuckets) (record this before changing it)" end' <<<"$pab")" || exit 2
row INFO account-block "-" "account $account" "$state"
if jq_true '.PublicAccessBlockConfiguration | (.BlockPublicAcls == true and .IgnorePublicAcls == true and .BlockPublicPolicy == true and .RestrictPublicBuckets == true)' "$pab"; then
  : # fully on already: turning it on changes nothing
else
  for bucket in "${BUCKETS[@]}"; do
    [ -n "$bucket" ] || continue
    st="$(aws_ro_or_empty NoSuchBucketPolicy s3api get-bucket-policy-status --bucket "$bucket" --region "$HOME_REGION")" || exit 2
    is_public="$(jq -r '.PolicyStatus.IsPublic // false' <<<"$st")" || exit 2
    if [ "$is_public" = true ]; then
      row FAIL public-access "-" "s3 bucket $bucket" "public bucket policy: the account block would cut it"
    fi
    acl="$(aws_ro s3api get-bucket-acl --bucket "$bucket" --region "$HOME_REGION")" || exit 2
    if jq_true '[.Grants[]?.Grantee.URI // empty | select(endswith("/global/AllUsers") or endswith("/global/AuthenticatedUsers"))] | length > 0' "$acl"; then
      row FAIL public-access "-" "s3 bucket $bucket" "public ACL grant: the account block would cut it"
    fi
    own="$(aws_ro_or_empty OwnershipControlsNotFoundError s3api get-bucket-ownership-controls --bucket "$bucket" --region "$HOME_REGION")" || exit 2
    ownership="$(jq -r '.OwnershipControls.Rules[0].ObjectOwnership // "none"' <<<"$own")" || exit 2
    if [ "$ownership" != BucketOwnerEnforced ]; then
      row WARN acls-enabled "-" "s3 bucket $bucket" "ACLs are enabled (ObjectOwnership=${ownership}): ignore_public_acls would also cut public-read object ACLs, which this audit does not read; check the objects by hand"
    fi
  done
  # Access points are regional: look in every enabled region.
  for region in "${ENABLED[@]}"; do
    aps="$(aws_ro s3control list-access-points --account-id "$account" --region "$region")" || exit 2
    aplist="$(jq -r '.AccessPointList[]? | select(.NetworkOrigin == "Internet") | [.Name, (.Bucket // "-")] | @tsv' <<<"$aps")" || exit 2
    while IFS=$'\t' read -r apname apbucket; do
      [ -n "$apname" ] || continue
      row FAIL public-access "$region" "s3 access point $apname" "internet-facing access point on bucket $apbucket: the account block would cut it"
    done <<<"$aplist"
  done
fi

# ---- (d) principals with IAM write rights --------------------------------------------------------------------------------------------
details="$(aws_ro iam get-account-authorization-details --filter User Group Role --region "$HOME_REGION")" || exit 2
oaar_arn="arn:${partition}:iam::${account}:role/${OAAR_NAME}"
principals="$(jq -r '([.UserDetailList[]?.Arn] + [.GroupDetailList[]?.Arn] + [.RoleDetailList[]? | select((.Path // "/") | startswith("/aws-service-role/") | not) | .Arn])[]' <<<"$details")" || exit 2
while IFS= read -r arn; do
  [ -n "$arn" ] || continue
  sim="$(aws_ro iam simulate-principal-policy --policy-source-arn "$arn" --action-names "${IAM_WRITE_ACTIONS[@]}" --resource-arns '*' --region "$HOME_REGION")" || exit 2
  held="$(jq -r '[.EvaluationResults[]? | select(.EvalDecision == "allowed") | .EvalActionName] | join(",")' <<<"$sim")" || exit 2
  [ -n "$held" ] || continue
  sim2="$(aws_ro iam simulate-principal-policy --policy-source-arn "$arn" --action-names "${OAAR_ACTIONS[@]}" --resource-arns "$oaar_arn" --region "$HOME_REGION")" || exit 2
  if jq_true '[.EvaluationResults[]? | select(.EvalDecision == "allowed")] | length > 0' "$sim2"; then can=yes; else can=no; fi
  row WARN iam-write "-" "$arn" "holds ${held}; can-change-${OAAR_NAME}=${can} (before the SCP binds)"
done <<<"$principals"

echo "legacy-account-audit: ${FAILS} failing, ${WARNS} warning row(s)" >&2
if [ "$REPORT" = 1 ]; then exit 0; fi
if [ "$FAILS" -gt 0 ]; then exit 1; fi
if [ "$STRICT" = 1 ] && [ "$WARNS" -gt 0 ]; then exit 1; fi
exit 0

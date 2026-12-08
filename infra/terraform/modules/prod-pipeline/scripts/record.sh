#!/usr/bin/env bash
# The prod pipeline's release-record check (T-1302), run second in the Deploy build, right after the soak gate. Like gate.sh it is rendered
# into the zuz-prod-deploy project's inline buildspec, so it changes only when an administrator applies envs/prod-pipeline, never from a
# push. It decides whether the deploy may start, so it runs before any file of the release revision is executed or sourced, with the
# buildspec's fixed PATH.
#
# Usage: record.sh <target file> (an absolute path whose directory exists; the buildspec passes envs/prod/digests.auto.tfvars.json).
# Reads the release record /zuz/release/images/$IMAGE_TAG (T-0087, club-shared) as the prod CI role and refuses unless:
#   - the parameter is a String, its value's `tag` is IMAGE_TAG and its `images` has exactly admin, api, console, migrate and worker, each
#     sha256:<64 hex> (the check deploy.yml makes);
#   - `images`, rendered as app=digest pairs sorted by app and joined by commas, equals IMAGE_DIGESTS exactly: the digests Verify resolved
#     through ECR and logged for the approver (the verify buildspec exports them in that form);
#   - nothing exists at the target (a file, directory or symlink, a dangling one included), so nothing committed to the revision is
#     followed or overwritten.
# On success it writes {"image_digests": {...}} to the target through a mktemp file in the target's directory and moves it into place,
# so no partial file is left, and prints the five digests. Every refusal starts with `DEPLOY REFUSED:` and writes nothing.
# Env: IMAGE_TAG, IMAGE_DIGESTS, PROD_CI_ROLE_ARN, SHARED_REGION (club-shared's region, where the record lives; T-1310: there is no
# fallback to the pipeline's AWS_REGION). The AWS CLI reads only a config this script writes (HOME is a fresh
# directory, AWS_PROFILE and every AWS_ENDPOINT_URL* are unset); `ci` is the prod CI role from the build role's container credentials.
set -euo pipefail
umask 077

fail() {
  echo "DEPLOY REFUSED: $*"
  exit 1
}

out="${1:-}"
[ -n "$out" ] || fail "usage: record.sh <target file>"
[[ "$out" == /* ]] || fail "the target must be an absolute path."
tag="${IMAGE_TAG:-}"
digests_in="${IMAGE_DIGESTS:-}"
region="${SHARED_REGION:-}"
ci_role="${PROD_CI_ROLE_ARN:-}"
[[ "$tag" =~ ^sha-[0-9a-f]{12}$ ]] || fail "IMAGE_TAG must be sha- and 12 lowercase hex characters."
pair='sha256:[0-9a-f]{64}'
[[ "$digests_in" =~ ^admin=${pair},api=${pair},console=${pair},migrate=${pair},worker=${pair}$ ]] ||
  fail "IMAGE_DIGESTS must be admin, api, console, migrate and worker as app=sha256:<64 hex> pairs sorted by app."
[[ "$region" =~ ^[a-z]{2}(-[a-z]+)+-[0-9]+$ ]] || fail "SHARED_REGION (club-shared's region) must be a region name."
[[ "$ci_role" =~ ^arn:(aws|aws-cn|aws-us-gov):iam::[0-9]{12}:role/[A-Za-z0-9+=,.@_-]+$ ]] || fail "PROD_CI_ROLE_ARN must be an IAM role ARN."

out_dir="$(dirname -- "$out")"
[ ! -L "$out_dir" ] && [ -d "$out_dir" ] || fail "the target's directory ${out_dir} is missing or a symlink."
out_dir="$(realpath -e -- "$out_dir")"
out="${out_dir}/$(basename -- "$out")"
if [ -e "$out" ] || [ -L "$out" ]; then
  fail "something already exists at ${out}; it is never followed or overwritten."
fi

work="$(mktemp -d)"
tmp=""
trap 'rm -rf "$work"; [ -z "$tmp" ] || rm -f -- "$tmp"' EXIT
export HOME="$work/home"
mkdir "$HOME"
while IFS= read -r v; do
  case "$v" in AWS_ENDPOINT_URL*) unset "$v" ;; esac
done < <(compgen -e)
unset AWS_PROFILE AWS_DEFAULT_PROFILE AWS_CA_BUNDLE AWS_DATA_PATH
export AWS_SHARED_CREDENTIALS_FILE="$work/credentials"
export AWS_CONFIG_FILE="$work/config"
{
  echo "[profile ci]"
  echo "role_arn = ${ci_role}"
  echo "credential_source = EcsContainer"
  echo "role_session_name = zuz-prod-record"
  echo "region = ${region}"
} >"$AWS_CONFIG_FILE"

name="/zuz/release/images/${tag}"
err="$work/err"
rc=0
answer="$(aws ssm get-parameter --region "$region" --profile ci --name "$name" --output json 2>"$err")" || rc=$?
if [ "$rc" -ne 0 ]; then
  cat "$err" >&2
  fail "could not read the release record ${name}."
fi
type="$(jq -r '.Parameter.Type // ""' <<<"$answer" 2>/dev/null)" || fail "the release record ${name} is not valid JSON."
[ "$type" = "String" ] || fail "the release record ${name} is of type '${type}', not String."
value="$(jq -r '.Parameter.Value // ""' <<<"$answer")"
images="$(jq -cS --arg tag "$tag" '
  if (type == "object") and (.tag == $tag) and ((.images | type) == "object")
    and ((.images | keys) == ["admin", "api", "console", "migrate", "worker"])
    and all(.images[]; type == "string" and test("^sha256:[0-9a-f]{64}$"))
  then .images else error("bad") end' <<<"$value" 2>/dev/null)" ||
  fail "the release record ${name} is not a record of ${tag} with exactly the digests of admin, api, console, migrate and worker (sha256:<64 hex>)."
recorded="$(jq -r 'to_entries | map("\(.key)=\(.value)") | join(",")' <<<"$images")"
[ "$recorded" = "$digests_in" ] ||
  fail "the release record's digests differ from the ones Verify resolved through ECR (record: ${recorded}; Verify: ${digests_in})."

tmp="$(mktemp -- "${out_dir}/.record.XXXXXX")"
jq -c '{image_digests: .}' <<<"$images" >"$tmp"
mv -nT -- "$tmp" "$out" || fail "could not move the digests into place."
[ ! -e "$tmp" ] || fail "something appeared at ${out} while the check ran; nothing was written."
tmp=""
echo "Release record ${name} equals Verify's digests:"
jq -r 'to_entries[] | "zuz/\(.key)@\(.value)"' <<<"$images"

#!/usr/bin/env bash
# Writes the AWS CLI profiles the deploy workflow's steps use (T-0050): `deploy` is zuz-deploy in the environment's account, `staging` is
# zuz-deploy in the staging account (the prod gate reads staging's record through it). Both are chained from the credentials in the
# environment (the CI role's), so Terraform keeps the CI role as its ambient identity.
# T-0090: `record` is staging's zuz-deploy-record, the only role that may write staging's deploy record (deployed-image-tag, deployed-at,
# deploy-in-progress; T-0089) and that only zuz-github-staging-deploy may assume (T-0076). It is opt-in (WITH_RECORD_PROFILE=1) and for
# staging only: deploy.yml's staging job sets it and writes the record and the in-progress mark through it; deploy-web.yml never sets it
# (its job never writes the record, and runs as zuz-github-ci, which could not assume the role anyway). Prod keeps writing its own record
# through `deploy` (T-0079: the prod pipeline's deploy build, not GitHub, runs prod).
# `--codebuild` (T-0079, for the prod pipeline's deploy build): also writes `ci`, the prod CI role (PROD_CI_ROLE_ARN) assumed from the build
# role's container credentials (credential_source = EcsContainer), and chains `deploy` and `staging` from it with source_profile = ci, so the
# CLI refreshes every session by itself over a long build. Terraform's backend and aws providers read the same profile through
# AWS_PROFILE=ci in the build (the coder of T-1302 confirms; otherwise deploy.sh re-assumes between its phases in that mode).
# Env: ENVIRONMENT (staging|prod), STAGING_ACCOUNT, PROD_ACCOUNT (prod only), AWS_REGION, GITHUB_RUN_ID, WITH_RECORD_PROFILE (1 or unset,
# staging only), PROD_CI_ROLE_ARN (--codebuild only). In --codebuild mode STAGING_ACCOUNT_ID and PROD_ACCOUNT_ID name the accounts when the
# other names are unset, and CODEBUILD_BUILD_NUMBER stands in for GITHUB_RUN_ID. AWS_CONFIG_FILE overrides the target.
set -euo pipefail
codebuild=""
case "${1:-}" in
  "") ;;
  --codebuild) codebuild=1 ;;
  *)
    echo "::error::Usage: configure-profiles.sh [--codebuild]"
    exit 1
    ;;
esac
if [ -n "$codebuild" ]; then
  STAGING_ACCOUNT="${STAGING_ACCOUNT:-${STAGING_ACCOUNT_ID:-}}"
  PROD_ACCOUNT="${PROD_ACCOUNT:-${PROD_ACCOUNT_ID:-}}"
  GITHUB_RUN_ID="${GITHUB_RUN_ID:-${CODEBUILD_BUILD_NUMBER:-0}}"
  ci_role="${PROD_CI_ROLE_ARN:-}"
  if ! [[ "$ci_role" =~ ^arn:aws[a-z-]*:iam::[0-9]{12}:role/[A-Za-z0-9+=,.@_/-]+$ ]]; then
    echo "::error::PROD_CI_ROLE_ARN must be an IAM role ARN."
    exit 1
  fi
  source_line="source_profile = ci"
else
  source_line="credential_source = Environment"
fi
with_record="${WITH_RECORD_PROFILE:-}"
case "$with_record" in
  "") ;;
  1)
    if [ "$ENVIRONMENT" != "staging" ]; then
      echo "::error::WITH_RECORD_PROFILE is for staging only: prod writes its own record through the deploy profile."
      exit 1
    fi
    ;;
  *)
    echo "::error::WITH_RECORD_PROFILE must be 1 or unset."
    exit 1
    ;;
esac
case "$ENVIRONMENT" in
  staging) account="$STAGING_ACCOUNT" ;;
  prod) account="${PROD_ACCOUNT:-}" ;;
  *)
    echo "::error::environment must be staging or prod."
    exit 1
    ;;
esac
for value in "$account" "$STAGING_ACCOUNT"; do
  if ! [[ "$value" =~ ^[0-9]{12}$ ]]; then
    echo "::error::An account id variable is not a 12-digit AWS account id."
    exit 1
  fi
done
config="${AWS_CONFIG_FILE:-$HOME/.aws/config}"
mkdir -p "$(dirname "$config")"
{
  if [ -n "$codebuild" ]; then
    echo "[profile ci]"
    echo "role_arn = ${ci_role}"
    echo "credential_source = EcsContainer"
    echo "role_session_name = deploy-ci-${GITHUB_RUN_ID}"
    echo "region = ${AWS_REGION}"
    echo
  fi
  echo "[profile deploy]"
  echo "role_arn = arn:aws:iam::${account}:role/zuz-deploy"
  echo "$source_line"
  echo "role_session_name = deploy-${ENVIRONMENT}-${GITHUB_RUN_ID}"
  echo "region = ${AWS_REGION}"
  echo
  echo "[profile staging]"
  echo "role_arn = arn:aws:iam::${STAGING_ACCOUNT}:role/zuz-deploy"
  echo "$source_line"
  echo "role_session_name = deploy-read-staging-${GITHUB_RUN_ID}"
  echo "region = ${AWS_REGION}"
  if [ "$with_record" = "1" ]; then
    echo
    echo "[profile record]"
    echo "role_arn = arn:aws:iam::${STAGING_ACCOUNT}:role/zuz-deploy-record"
    echo "$source_line"
    echo "role_session_name = deploy-record-staging-${GITHUB_RUN_ID}"
    echo "region = ${AWS_REGION}"
  fi
} > "$config"

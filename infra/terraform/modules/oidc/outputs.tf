output "provider_arn" {
  value = aws_iam_openid_connect_provider.github.arn
}

output "role_arn" {
  value = aws_iam_role.ci.arn
}

output "prod_role_arn" {
  description = "The prod CI role: assumed only by the prod pipeline's deploy build (T-0078); not a GitHub repository variable any more."
  value       = aws_iam_role.ci_prod.arn
}

output "plan_role_arn" {
  description = "The read-only plan role (T-0094): set it as the TF_PLAN_ROLE_ARN repository variable."
  value       = aws_iam_role.plan.arn
}

output "staging_deploy_role_arn" {
  description = "The staging-deploy role (T-0076): deploy.yml on environment:staging from main alone. The AWS_STAGING_DEPLOY_ROLE_ARN repository variable (wired by T-0090)."
  value       = aws_iam_role.staging_deploy.arn
}

output "release_role_arn" {
  description = "The release role (T-0086): release.yml on main alone, the only role that may push a release image. The AWS_RELEASE_ROLE_ARN repository variable."
  value       = aws_iam_role.release.arn
}

output "handoff_role_arn" {
  description = "The handoff role (T-0078): release.yml on main alone; may only assume the prod pipeline's starter role. The AWS_PROD_HANDOFF_ROLE_ARN repository variable."
  value       = aws_iam_role.handoff.arn
}

# For envs/shared's tests (tests/oidc.tftest.hcl): the prod trust's statements as planned, and the handoff role's name, both known at
# plan time, so a root plan can show which trust the first apply writes.
output "prod_trust_statements" {
  description = "The prod CI role's trust statements (T-0074's closed shape before prod_pipeline_cutover, the deploy build alone after)."
  value       = data.aws_iam_policy_document.trust_prod.statement
}

output "handoff_role_name" {
  value = aws_iam_role.handoff.name
}

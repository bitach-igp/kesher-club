output "provider_arn" {
  value = aws_iam_openid_connect_provider.github.arn
}

output "role_arn" {
  value = aws_iam_role.ci.arn
}

output "prod_role_arn" {
  value = aws_iam_role.ci_prod.arn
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

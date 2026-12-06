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

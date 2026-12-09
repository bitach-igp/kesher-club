output "pipeline_role_arn" {
  value = aws_iam_role.pipeline.arn
}

output "pipeline_role_name" {
  value = aws_iam_role.pipeline.name
}

output "verify_role_arn" {
  value = aws_iam_role.verify.arn
}

output "verify_role_name" {
  value = aws_iam_role.verify.name
}

output "deploy_role_arn" {
  value = aws_iam_role.deploy.arn
}

output "deploy_role_name" {
  value = aws_iam_role.deploy.name
}

output "starter_role_arn" {
  description = "The repository variable AWS_PROD_PIPELINE_STARTER_ROLE_ARN (T-0079)."
  value       = aws_iam_role.starter.arn
}

output "starter_role_name" {
  value = aws_iam_role.starter.name
}

output "pipeline_name" {
  description = "The repository variable PROD_PIPELINE_NAME (T-0079)."
  value       = aws_codepipeline.this.name
}

output "pipeline_arn" {
  value = aws_codepipeline.this.arn
}

output "artifact_bucket_name" {
  value = module.base.artifact_bucket_name
}

output "kms_key_arn" {
  value = module.base.kms_key_arn
}

output "terraform_vars_parameter_name" {
  description = "Put prod's TERRAFORM_VARS here (docs/setup/prod-pipeline.md)."
  value       = module.base.terraform_vars_parameter_name
}

output "pager_endpoint_parameter_name" {
  description = "Put prod's pager endpoint here (docs/setup/prod-pipeline.md)."
  value       = module.base.pager_endpoint_parameter_name
}

output "github_token_secret_name" {
  description = "Put the fine-grained, read-only GitHub token here (docs/setup/prod-pipeline.md)."
  value       = module.base.github_token_secret_name
}

output "approvers" {
  description = "The prod release approvers: the IAM group or the Identity Center permission set. The only principals allowed to approve."
  value       = module.base.approvers
}

output "approver_policy_json" {
  description = "For a permission set: paste this in as its inline policy."
  value       = module.base.approver_policy_json
}

output "pipeline_name" {
  description = "The repository variable PROD_PIPELINE_NAME (T-0079); start and approve executions of this pipeline (docs/setup/prod-pipeline.md)."
  value       = module.pipeline.pipeline_name
}

output "pipeline_arn" {
  description = "The prod release pipeline's ARN."
  value       = module.pipeline.pipeline_arn
}

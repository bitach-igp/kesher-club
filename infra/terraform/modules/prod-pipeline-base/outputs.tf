output "artifact_bucket_name" {
  value = aws_s3_bucket.artifacts.id
}

output "artifact_bucket_arn" {
  value = aws_s3_bucket.artifacts.arn
}

output "kms_key_arn" {
  description = "The artifact store's customer key."
  value       = aws_kms_key.artifacts.arn
}

output "terraform_vars_parameter_name" {
  value = aws_ssm_parameter.terraform_vars.name
}

output "terraform_vars_parameter_arn" {
  value = aws_ssm_parameter.terraform_vars.arn
}

output "pager_endpoint_parameter_name" {
  value = aws_ssm_parameter.pager_endpoint.name
}

output "pager_endpoint_parameter_arn" {
  value = aws_ssm_parameter.pager_endpoint.arn
}

output "github_token_secret_name" {
  value = aws_secretsmanager_secret.github_token.name
}

output "github_token_secret_arn" {
  value = aws_secretsmanager_secret.github_token.arn
}

output "pipeline_role_arns" {
  description = "The composed ARNs of T-0084's roles that the bucket, key and secret policies admit."
  value       = local.role_arn
}

output "pipeline_arn" {
  description = "The composed ARN of T-0096's pipeline."
  value       = local.pipeline_arn
}

output "approve_action_arn" {
  description = "The only resource the approvers may call PutApprovalResult on."
  value       = local.approve_action_arn
}

output "approvers" {
  description = "Who approves prod releases: the IAM group or the Identity Center permission set (exactly one is set). T-0083 and T-0085 read this."
  value = {
    iam_group_name      = local.has_group ? var.approver_iam_group_name : null
    permission_set_name = local.has_permission_set ? var.approver_permission_set_name : null
  }
}

output "approver_policy_json" {
  description = "The approver policy document; for a permission set, the owner pastes it in as its inline policy."
  value       = data.aws_iam_policy_document.approver.json
}

output "approver_policy_arn" {
  description = "The managed approver policy, attached to the approver group; null for a permission set."
  value       = one(aws_iam_policy.approver[*].arn)
}

output "project_arns" {
  description = "The composed ARNs of T-0096's two CodeBuild projects."
  value       = local.project_arns
}

output "guard_policy_arn" {
  description = "The managed deny policy (T-0085), attached to the guarded principals."
  value       = aws_iam_policy.guard.arn
}

output "guard_policy_json" {
  description = "The guard's policy document; for an Identity Center permission set T-0083 lists, paste it into the permission set."
  value       = local.guard_policy_json
}

output "guarded" {
  description = "The principals the guard is attached to (T-0083's audit checks this against what it finds)."
  value = {
    role_names  = var.guarded_role_names
    user_names  = var.guarded_user_names
    group_names = var.guarded_group_names
  }
}

output "approver_user_arns" {
  description = "The approver group's members when the guard was planned; their credentials are denied to the guarded principals."
  value       = local.approver_user_arns
}

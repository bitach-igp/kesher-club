variable "pipeline_name" {
  description = "Name of the prod release pipeline (T-0096 creates it under this name)."
  type        = string
  default     = "zuz-prod-release"
}

variable "verify_project_name" {
  description = "Name of the verify CodeBuild project (T-0096)."
  type        = string
  default     = "zuz-prod-verify"
}

variable "deploy_project_name" {
  description = "Name of the deploy CodeBuild project (T-0096)."
  type        = string
  default     = "zuz-prod-deploy"
}

variable "pipeline_role_name" {
  description = "Name of the pipeline service role (T-0084). Composed into ARNs here, so the role need not exist yet."
  type        = string
  default     = "zuz-prod-pipeline"
}

variable "verify_role_name" {
  description = "Name of the verify build role (T-0084)."
  type        = string
  default     = "zuz-prod-pipeline-verify"
}

variable "deploy_role_name" {
  description = "Name of the deploy build role (T-0084)."
  type        = string
  default     = "zuz-prod-pipeline-deploy"
}

variable "artifact_bucket_name" {
  description = "Name of the artifact bucket. Null composes zuz-prod-pipeline-artifacts-<account id>."
  type        = string
  default     = null
}

variable "kms_key_alias" {
  description = "Alias (without the alias/ prefix) of the artifact store's customer key."
  type        = string
  default     = "zuz-prod-pipeline-artifacts"
}

variable "terraform_vars_parameter" {
  description = "SSM parameter holding prod's TERRAFORM_VARS (String). The owner puts the value; Terraform never reads it back."
  type        = string
  default     = "/zuz/prod/pipeline/terraform-vars"
}

variable "pager_endpoint_parameter" {
  description = "SSM parameter holding prod's pager endpoint (SecureString). The owner puts the value."
  type        = string
  default     = "/zuz/prod/pipeline/pager-endpoint"
}

variable "github_token_secret_name" {
  description = "Secrets Manager secret holding the fine-grained, read-only GitHub token the verify build uses. The owner puts the value."
  type        = string
  default     = "zuz/prod/pipeline/github-read-token"
}

variable "secret_admin_principal_arns" {
  description = "aws:PrincipalArn values (ArnLike patterns allowed, e.g. an Identity Center administrator role) that may put the GitHub token. Everyone else is denied secretsmanager:PutSecretValue."
  type        = list(string)

  validation {
    condition     = length(var.secret_admin_principal_arns) > 0
    error_message = "Name at least one principal that may put the GitHub token; with none, nobody could ever set it."
  }
}

variable "approver_iam_group_name" {
  description = "IAM group whose members approve prod releases; the approver policy is attached to it. Set this or approver_permission_set_name, not both."
  type        = string
  default     = null
}

variable "approver_permission_set_name" {
  description = "Identity Center permission set whose users approve prod releases; the owner pastes the approver_policy_json output into it. Set this or approver_iam_group_name, not both."
  type        = string
  default     = null
}

variable "approver_policy_name" {
  description = "Name of the managed approver policy (created only for an IAM group)."
  type        = string
  default     = "zuz-prod-pipeline-approve"
}

variable "tags" {
  type    = map(string)
  default = {}
}

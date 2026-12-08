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

# --- Guard (T-0085) -------------------------------------------------------------------------------------------------------------

variable "starter_role_name" {
  description = "Name of the starter role (T-0084). One of the pipeline's own roles: the guard is never attached to it."
  type        = string
  default     = "zuz-prod-pipeline-start"
}

variable "codeconnections_connection_arn" {
  description = "The pipeline's CodeConnections connection (T-0096). The guard denies changing or deleting it; null leaves that statement out."
  type        = string
  default     = null
}

variable "deployed_parameter_prefix" {
  description = "Prefix of prod's deploy record (/zuz/prod/deployed-image-tag, deployed-at), which Verify and the gate read. The guard denies writing it; prod's zuz-deploy is the one writer."
  type        = string
  default     = "/zuz/prod/deployed-"
}

variable "guard_policy_name" {
  description = "Name of the managed deny policy attached to the guarded principals."
  type        = string
  default     = "zuz-prod-pipeline-guard"
}

variable "guarded_role_names" {
  description = "IAM role names (no path) of the legacy principals the guard is attached to, from T-0083's audit (its guarded_role_names line)."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for n in var.guarded_role_names : can(regex("^[A-Za-z0-9+=,.@_-]{1,64}$", n))])
    error_message = "guarded_role_names takes plain role names: no path, no ARN, no wildcard."
  }
}

variable "guarded_user_names" {
  description = "IAM user names (no path) the guard is attached to, from T-0083's audit."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for n in var.guarded_user_names : can(regex("^[A-Za-z0-9+=,.@_-]{1,64}$", n))])
    error_message = "guarded_user_names takes plain user names: no path, no ARN, no wildcard."
  }
}

variable "guarded_group_names" {
  description = "IAM group names (no path) the guard is attached to, from T-0083's audit."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for n in var.guarded_group_names : can(regex("^[A-Za-z0-9+=,.@_-]{1,128}$", n))])
    error_message = "guarded_group_names takes plain group names: no path, no ARN, no wildcard."
  }
}

variable "prod_deploy_role_name" {
  description = "Prod's deploy role (envs/prod). It writes the deploy record, so it gets its own inline deny in envs/prod instead of this guard, and is refused here."
  type        = string
  default     = "zuz-deploy"
}

variable "admin_role_names" {
  description = "Administration paths the guard is never attached to: the organization's access role and prod's break-glass role. A guarded administrator could not detach the guard again (only the root user could), nor apply this root."
  type        = list(string)
  default     = ["OrganizationAccountAccessRole", "zuz-break-glass"]
}

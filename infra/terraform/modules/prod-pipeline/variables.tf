variable "pipeline_name" {
  description = "Name of the prod release pipeline; T-0096 creates it under this name, the trust conditions compose its ARN."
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
  description = "Pipeline service role. Must equal modules/prod-pipeline-base's pipeline_role_name (T-0081 composes its ARN)."
  type        = string
  default     = "zuz-prod-pipeline"
}

variable "verify_role_name" {
  description = "Verify build role. Must equal modules/prod-pipeline-base's verify_role_name."
  type        = string
  default     = "zuz-prod-pipeline-verify"
}

variable "deploy_role_name" {
  description = "Deploy build role. Must equal modules/prod-pipeline-base's deploy_role_name."
  type        = string
  default     = "zuz-prod-pipeline-deploy"
}

variable "starter_role_name" {
  description = "Role the shared account's handoff role assumes to start the pipeline."
  type        = string
  default     = "zuz-prod-pipeline-start"
}

variable "shared_account_id" {
  description = "club-shared: holds the zuz/* ECR repositories, the prod CI role and the GitHub handoff role."
  type        = string
}

variable "prod_ci_role_name" {
  description = "The shared account's prod CI role the deploy build assumes (T-0078 re-trusts it to the deploy build role alone)."
  type        = string
  default     = "zuz-github-ci-prod"
}

variable "handoff_role_name" {
  description = "The shared account's GitHub OIDC handoff role (T-0078), the only principal the starter role trusts."
  type        = string
  default     = "zuz-github-prod-handoff"
}

variable "ecr_repository_names" {
  description = "The release images the verify build checks, in the shared account's registry (same region as the pipeline)."
  type        = list(string)
  default     = ["zuz/api", "zuz/worker", "zuz/admin", "zuz/console", "zuz/migrate"]
}

variable "deployed_image_tag_parameter" {
  description = "Prod's record of the deployed tag, which the verify build reads to find the commit now in prod."
  type        = string
  default     = "/zuz/prod/deployed-image-tag"
}

variable "artifact_bucket_arn" {
  description = "T-0081's artifact bucket."
  type        = string
}

variable "artifact_kms_key_arn" {
  description = "T-0081's artifact store key."
  type        = string
}

variable "terraform_vars_parameter_arn" {
  description = "T-0081's TERRAFORM_VARS parameter."
  type        = string
}

variable "pager_endpoint_parameter_arn" {
  description = "T-0081's pager endpoint parameter."
  type        = string
}

variable "github_token_secret_arn" {
  description = "T-0081's GitHub read-token secret."
  type        = string
}

variable "codeconnections_connection_arn" {
  description = "The CodeConnections connection to the GitHub organisation (created by the owner, T-0096)."
  type        = string
}

variable "approval_topic_arn" {
  description = "SNS topic the approval action notifies; null for none."
  type        = string
  default     = null
}

variable "tags" {
  type    = map(string)
  default = {}
}

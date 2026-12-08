variable "prod_account_id" {
  description = "The prod account (the owner's existing account that runs the prod stack and its pipeline). The provider refuses any other."
  type        = string
}

variable "region" {
  description = "Region of the prod stack and its pipeline (the region envs/prod uses)."
  type        = string
}

variable "secret_admin_principal_arns" {
  description = "aws:PrincipalArn values (ArnLike patterns allowed, e.g. the owner's Identity Center administrator role) that may put the GitHub read token."
  type        = list(string)
}

variable "approver_iam_group_name" {
  description = "IAM group of the prod release approvers. Set this or approver_permission_set_name, not both."
  type        = string
  default     = null
}

variable "approver_permission_set_name" {
  description = "Identity Center permission set of the prod release approvers. Set this or approver_iam_group_name, not both."
  type        = string
  default     = null
}

variable "shared_account_id" {
  description = "club-shared: the zuz/* ECR repositories, the prod CI role the deploy build assumes and the GitHub handoff role that may start the pipeline."
  type        = string
}

variable "shared_region" {
  description = "T-1310: club-shared's region (envs/shared's region), where its ECR and release record are. Required: the pipeline runs in var.region, which differs."
  type        = string
}

variable "codeconnections_connection_arn" {
  description = "The CodeConnections connection to the GitHub organisation, created and completed by the owner (AVAILABLE)."
  type        = string
}

variable "approval_topic_arn" {
  description = "SNS topic the approval action notifies; null for none."
  type        = string
  default     = null
}

variable "guarded_role_names" {
  description = "T-0085: legacy IAM roles the pipeline guard is attached to (T-0083's audit prints this line). Empty attaches it nowhere."
  type        = list(string)
  default     = []
}

variable "guarded_user_names" {
  description = "T-0085: legacy IAM users the pipeline guard is attached to (T-0083's audit)."
  type        = list(string)
  default     = []
}

variable "guarded_group_names" {
  description = "T-0085: legacy IAM groups the pipeline guard is attached to (T-0083's audit)."
  type        = list(string)
  default     = []
}

# T-0096. Null takes the module's default.
variable "github_repository" {
  description = "owner/repo the pipeline clones (module default: this repository)."
  type        = string
  default     = null
}

variable "staging_account_id" {
  description = "The staging account, whose record the soak gate reads. Required before a deploy: unset, the gate refuses."
  type        = string
  default     = null
}

variable "codebuild_image" {
  description = "Versioned CodeBuild image of both builds (module default aws/codebuild/standard:7.0)."
  type        = string
  default     = null
}

variable "review_status_creator" {
  description = "The zuz-autopilot App's bot login whose autopilot/review success Verify accepts. Empty or null fails the plan."
  type        = string
  default     = "zuz-autopilot[bot]"
}

variable "provenance_since_commit" {
  description = "Commits at or before this one are not checked for provenance; required while prod has no record (first deploy)."
  type        = string
  default     = null
}

variable "provenance_accepted_commits" {
  description = "Commits accepted without a reviewed pull request; each is named in the approval's PROVENANCE count."
  type        = list(string)
  default     = null
}

variable "log_retention_in_days" {
  description = "Retention of the two build log groups, at least 7 (the approval timeout). Module default 365."
  type        = number
  default     = null
}

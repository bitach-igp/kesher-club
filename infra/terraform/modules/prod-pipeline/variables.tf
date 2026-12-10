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

variable "shared_region" {
  description = "T-1310: club-shared's region, where its ECR repositories and the release record (/zuz/release/images/*) live. Required, no default: the pipeline runs in prod's region, which differs."
  type        = string
  validation {
    condition     = can(regex("^[a-z]{2}(-[a-z]+)+-[0-9]+$", var.shared_region))
    error_message = "shared_region is a region name such as the one club-shared runs in."
  }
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
  description = "The release images the verify build checks, in the shared account's registry (in var.shared_region; the replica in the pipeline's region is looked up by digest)."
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

variable "permissions_boundary_arn" {
  description = "T-1315: the permissions boundary of every role this module creates, zuz-prod-pipeline-boundary (created by envs/prod; envs/prod-pipeline reads it)."
  type        = string

  validation {
    condition     = can(regex("^arn:[a-z-]+:iam::[0-9]{12}:policy/zuz-prod-pipeline-boundary$", var.permissions_boundary_arn))
    error_message = "permissions_boundary_arn must be the ARN of the managed policy zuz-prod-pipeline-boundary."
  }
}

variable "tags" {
  type    = map(string)
  default = {}
}

# --- T-0096: the pipeline and its builds -----------------------------------------------------------------------------------------

variable "github_repository" {
  description = "owner/repo the pipeline clones and Verify checks the pull requests of."
  type        = string
  default     = "bitach-igp/zuzime"
  nullable    = false
  validation {
    condition     = can(regex("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", var.github_repository))
    error_message = "github_repository is owner/repo."
  }
}

variable "staging_account_id" {
  description = "The staging account, whose record the soak gate reads. Unset, the gate refuses (nothing deploys)."
  type        = string
  default     = null
  validation {
    condition     = var.staging_account_id == null || can(regex("^[0-9]{12}$", var.staging_account_id))
    error_message = "staging_account_id is a 12-digit account id."
  }
}

variable "codebuild_image" {
  description = "CodeBuild image of both builds: a versioned curated tag, never latest."
  type        = string
  default     = "aws/codebuild/standard:7.0"
  nullable    = false
  validation {
    condition     = can(regex(":[0-9]+\\.[0-9]+$", var.codebuild_image))
    error_message = "codebuild_image must end in a version tag such as :7.0."
  }
}

variable "review_status_creator" {
  description = "T-0082: the one GitHub login (the zuz-autopilot App's bot) whose autopilot/review success Verify accepts."
  type        = string
  default     = "zuz-autopilot[bot]"
}

variable "provenance_since_commit" {
  description = "T-0082: commits at or before this one are not checked for provenance (required on a first deploy)."
  type        = string
  default     = null
  validation {
    condition     = var.provenance_since_commit == null || can(regex("^[0-9a-f]{40}$", var.provenance_since_commit))
    error_message = "provenance_since_commit is a full commit sha."
  }
}

variable "provenance_accepted_commits" {
  description = "T-0082: commits accepted without a reviewed pull request (each named in PROVENANCE)."
  type        = list(string)
  default     = []
  nullable    = false
  validation {
    condition     = alltrue([for c in var.provenance_accepted_commits : can(regex("^[0-9a-f]{40}$", c))])
    error_message = "provenance_accepted_commits holds full commit shas."
  }
}

variable "log_retention_in_days" {
  description = "Retention of both build log groups. At least the approval's 7-day timeout, so VERIFY_LOG_URL opens while it waits."
  type        = number
  default     = 365
  nullable    = false
  validation {
    condition     = var.log_retention_in_days >= 7 && contains([7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653], var.log_retention_in_days)
    error_message = "log_retention_in_days is a CloudWatch retention value of at least 7 (the approval's timeout)."
  }
}

variable "terraform_version" {
  description = "Terraform release the deploy build downloads (T-1302); keep it equal to deploy.yml's TERRAFORM_VERSION."
  type        = string
  default     = "1.9.8"
  nullable    = false
  validation {
    condition     = can(regex("^[0-9]+\\.[0-9]+\\.[0-9]+$", var.terraform_version))
    error_message = "terraform_version must look like 1.9.8."
  }
}

variable "terraform_zip_sha256" {
  description = "SHA256 of terraform_<terraform_version>_linux_amd64.zip from HashiCorp's SHA256SUMS; the deploy build refuses a download that differs. The default is for 1.9.8: change both together."
  type        = string
  default     = "186e0145f5e5f2eb97cbd785bc78f21bae4ef15119349f6ad4fa535b83b10df8"
  nullable    = false
  validation {
    condition     = can(regex("^[0-9a-f]{64}$", var.terraform_zip_sha256))
    error_message = "terraform_zip_sha256 must be 64 lowercase hex characters."
  }
}

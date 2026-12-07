variable "release_apps" {
  description = "Apps with a release repository, <release_prefix>/<app> (e.g. api, worker, admin, console, migrate)."
  type        = set(string)
}

variable "preview_apps" {
  description = "Apps with a pull-request preview repository, <preview_prefix>/<app> (e.g. api, worker, admin)."
  type        = set(string)
}

variable "release_prefix" {
  description = "Name prefix of the release repositories. The registry's enhanced-scanning filter in envs/shared matches it."
  type        = string
  default     = "zuz"
}

variable "preview_prefix" {
  description = "Name prefix of the preview repositories. Must differ from release_prefix so the two sets never share a repository."
  type        = string
  default     = "zuz-preview"

  validation {
    condition     = var.preview_prefix != var.release_prefix
    error_message = "preview_prefix must differ from release_prefix."
  }
}

variable "kms_key_arn" {
  description = "Customer-managed KMS key that encrypts every repository."
  type        = string
}

variable "release_pull_account_ids" {
  description = "Accounts (staging and prod) whose principals may pull release images."
  type        = list(string)

  validation {
    condition     = alltrue([for id in var.release_pull_account_ids : can(regex("^[0-9]{12}$", id))])
    error_message = "Every release pull account id must be 12 digits."
  }
}

variable "preview_pull_account_ids" {
  description = "Accounts (staging only) whose principals may pull preview images. Prod must never be listed."
  type        = list(string)

  validation {
    condition     = alltrue([for id in var.preview_pull_account_ids : can(regex("^[0-9]{12}$", id))])
    error_message = "Every preview pull account id must be 12 digits."
  }
}

variable "release_pusher_role_arns" {
  description = "IAM roles that alone may push to (and delete from) the release repositories: the release role (T-0086)."
  type        = list(string)

  validation {
    condition     = length(var.release_pusher_role_arns) > 0
    error_message = "At least one release pusher role is required: an empty list would leave the push Deny with no exception."
  }

  validation {
    condition     = alltrue([for arn in var.release_pusher_role_arns : can(regex("^arn:[a-z-]+:iam::[0-9]{12}:role/.+$", arn))])
    error_message = "Every release pusher must be an IAM role ARN (arn:<partition>:iam::<account>:role/<name>)."
  }
}

variable "preview_pusher_role_arns" {
  description = "IAM roles that alone may push to (and delete from) the preview repositories: the non-prod CI role. Never a release pusher."
  type        = list(string)

  validation {
    condition     = length(var.preview_pusher_role_arns) > 0
    error_message = "At least one preview pusher role is required: an empty list would leave the push Deny with no exception."
  }

  validation {
    condition     = alltrue([for arn in var.preview_pusher_role_arns : can(regex("^arn:[a-z-]+:iam::[0-9]{12}:role/.+$", arn))])
    error_message = "Every preview pusher must be an IAM role ARN (arn:<partition>:iam::<account>:role/<name>)."
  }

  validation {
    condition     = length(setintersection(toset(var.preview_pusher_role_arns), toset(var.release_pusher_role_arns))) == 0
    error_message = "A role may not push to both sets: a release pusher must not also be a preview pusher."
  }
}

variable "denied_admin_principal_pattern" {
  description = "ArnLike pattern of the roles that may never change a repository's policy, lifecycle or mutability, nor delete it (in club-shared arn:<partition>:iam::<shared account>:role/zuz-*). The identity that applies the root must NOT match it."
  type        = string

  validation {
    condition     = can(regex("^arn:[a-z-]+:iam::[0-9]{12}:role/[A-Za-z0-9+=,.@_/-]+\\*$", var.denied_admin_principal_pattern))
    error_message = "denied_admin_principal_pattern must be arn:<partition>:iam::<12 digits>:role/<prefix>* with a non-empty prefix and one trailing *."
  }
}

variable "tags" {
  description = "Tags for every repository."
  type        = map(string)
  default     = {}
}

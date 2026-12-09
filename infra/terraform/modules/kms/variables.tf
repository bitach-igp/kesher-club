variable "name" {
  description = "Alias name (without the alias/ prefix), e.g. zuz-prod-rds."
  type        = string
}

variable "description" {
  description = "What the key protects."
  type        = string
}

variable "deletion_window_in_days" {
  description = "Waiting period before a scheduled deletion completes."
  type        = number
  default     = 30
}

variable "service_principals" {
  description = "AWS service principals allowed to use the key (e.g. logs.us-east-1.amazonaws.com)."
  type        = list(string)
  default     = []
}

variable "cross_account_ids" {
  description = "Account IDs allowed to decrypt/re-encrypt with this key, used for cross-account backup copies."
  type        = list(string)
  default     = []
}

variable "cross_account_narrow" {
  description = "T-1343: narrow the cross-account statement. kms:CreateGrant only with kms:GrantIsForAWSResource = true, the decrypt family only under kms:ViaService = cross_account_via_services. false (the default) keeps T-1331's broad statement; setting it back to false is the rollback."
  type        = bool
  default     = false
}

variable "cross_account_via_services" {
  description = "kms:ViaService values the narrowed statement allows, e.g. backup.eu-central-1.amazonaws.com and rds.eu-central-1.amazonaws.com (T-1343). Used only when cross_account_narrow is true, and then must not be empty."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for v in var.cross_account_via_services : can(regex("^(backup|rds)\\.[a-z0-9-]+\\.amazonaws\\.com$", v))])
    error_message = "each cross_account_via_services value must be backup.<region>.amazonaws.com or rds.<region>.amazonaws.com."
  }
}

variable "cloudfront_distribution_arns" {
  description = "CloudFront distributions allowed to decrypt with this key (Origin Access Control reading an SSE-KMS bucket). Empty grants CloudFront nothing."
  type        = list(string)
  default     = []
}

variable "tags" {
  type    = map(string)
  default = {}
}

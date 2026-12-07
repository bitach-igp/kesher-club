variable "name" {
  type = string
}

variable "vpc_id" {
  type = string
}

variable "vpc_cidr" {
  type = string
}

variable "subnet_ids" {
  description = "Public subnets for an internet-facing ALB, private subnets for an internal one."
  type        = list(string)
}

variable "internal" {
  type    = bool
  default = false
}

variable "allowed_security_group_ids" {
  description = "Internal ALB only. When non-empty, replaces the VPC-CIDR ingress: only these security groups may connect (T-0069). An empty list on an internal ALB reverts to the VPC-wide rule, which admits Client VPN users too."
  type        = list(string)
  default     = []
}

variable "certificate_arn" {
  type = string
}

variable "access_logs_bucket" {
  description = "S3 bucket (SSE-S3, ELB log delivery policy) for access logs."
  type        = string
}

variable "deletion_protection" {
  type    = bool
  default = true
}

variable "webhook_listener" {
  description = "Dedicated provider-webhook listener; null disables it."
  type = object({
    port          = optional(number, 8443)
    allowed_cidrs = list(string)
    path_prefix   = optional(string, "/webhooks/")
  })
  default = null
}

variable "managed_rule_groups" {
  type = list(string)
  default = [
    "AWSManagedRulesCommonRuleSet",
    "AWSManagedRulesKnownBadInputsRuleSet",
    "AWSManagedRulesAmazonIpReputationList",
  ]
}

variable "large_body_route" {
  description = <<-EOT
    The one route allowed past the common rule set's SizeRestrictions_BODY (bodies over 8 KB): POST to a host and a path.
    `host` is the exact lowercase Host header; `path_regex` is a full-match RE2 expression on the URI path.
    null (the default) keeps the rule blocking everywhere. Every other route still blocks oversized bodies.
  EOT
  type = object({
    host       = string
    path_regex = string
    method     = optional(string, "POST")
  })
  default = null
}

variable "rate_limit_per_5_minutes" {
  type    = number
  default = 2000
}

variable "sso_rate_limit_per_5_minutes" {
  description = "T-1133: requests per client IP per 5 minutes to the SSO paths (sso_path_regex) before the WAF blocks; null turns the rule off."
  type        = number
  default     = 100
  nullable    = true
  validation {
    condition     = var.sso_rate_limit_per_5_minutes == null || try(var.sso_rate_limit_per_5_minutes >= 10 && var.sso_rate_limit_per_5_minutes <= 2000, false)
    error_message = "sso_rate_limit_per_5_minutes must be null or between 10 (the WAF minimum) and 2000 (the global limit's default)."
  }
}

variable "sso_path_regex" {
  description = "T-1133: the URI paths the SSO rate rule counts (RE2, matched after URL decoding): every public staff SSO operation."
  type        = string
  default     = "^/v1/(institutions/[^/]+/sso(/link)?/start|sso/(callback|exchange))/?$"
}

variable "log_kms_key_arn" {
  type = string
}

variable "log_retention_days" {
  type    = number
  default = 90
}

variable "tags" {
  type    = map(string)
  default = {}
}

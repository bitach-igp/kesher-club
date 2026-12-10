variable "name" {
  description = "Name of the SES configuration set, e.g. zuz-staging. Set the environment's ses_configuration_set to the same value so sends name it."
  type        = string
}

variable "domain" {
  description = "The domain SES sends as (the From address's domain). The identity is the domain, so any address under it is verified. Null when existing_identity_arn names an identity this module does not create."
  type        = string
  default     = null

  validation {
    condition     = var.domain == null || can(regex("^([a-z0-9]([a-z0-9-]*[a-z0-9])?\\.)+[a-z]{2,}$", var.domain))
    error_message = "domain must be a lowercase DNS name such as staging.zuzime.com."
  }
}

variable "existing_identity_arn" {
  description = "T-1318: the ARN of an SES identity that already exists and is not this module's to manage (prod's, shared with legacy systems). Set, the module creates no identity, DKIM or MAIL FROM resource, reports no dns, and grants send on exactly this ARN (plus its own configuration set). Needs domain unset, and the ARN in the aws provider's region. Name the configuration set on every send: the shared identity's default is not ZuZ's."
  type        = string
  default     = null

  validation {
    condition     = var.existing_identity_arn == null || can(regex("^arn:[a-z-]+:ses:[a-z0-9-]+:[0-9]{12}:identity/[^*?]+$", coalesce(var.existing_identity_arn, "")))
    error_message = "existing_identity_arn must be a full SES identity ARN (arn:<partition>:ses:<region>:<account>:identity/<name>), no wildcard."
  }
}

variable "mail_from_subdomain" {
  description = "Label of the custom MAIL FROM (bounce) domain under var.domain. SPF for SES is published there, not at the apex."
  type        = string
  default     = "mail"

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?$", var.mail_from_subdomain))
    error_message = "mail_from_subdomain must be a single lowercase DNS label."
  }
}

variable "sms_resource_arns" {
  description = "ARNs sms-voice:SendTextMessage is granted on: the origination identity (phone number, sender ID or pool) and, when used, the configuration set and a protect configuration, if used (the types the SendTextMessage reference lists; not the opt-out list). Empty grants no SMS permission."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for a in var.sms_resource_arns : startswith(a, "arn:") && !strcontains(a, "*")])
    error_message = "sms_resource_arns must be full ARNs with no wildcard."
  }
}

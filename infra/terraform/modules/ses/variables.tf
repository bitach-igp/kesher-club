variable "name" {
  description = "Name of the SES configuration set, e.g. kesher-staging. Set the environment's ses_configuration_set to the same value so sends name it."
  type        = string
}

variable "domain" {
  description = "The domain SES sends as (the From address's domain). The identity is the domain, so any address under it is verified."
  type        = string

  validation {
    condition     = can(regex("^([a-z0-9]([a-z0-9-]*[a-z0-9])?\\.)+[a-z]{2,}$", var.domain))
    error_message = "domain must be a lowercase DNS name such as staging.kesher.club."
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
  description = "ARNs sms-voice:SendTextMessage is granted on: the origination identity (phone number, sender ID or pool) and, when used, the configuration set and opt-out list. Empty grants no SMS permission."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for a in var.sms_resource_arns : startswith(a, "arn:") && !strcontains(a, "*")])
    error_message = "sms_resource_arns must be full ARNs with no wildcard."
  }
}

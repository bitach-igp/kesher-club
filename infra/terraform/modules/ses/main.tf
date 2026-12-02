# Amazon SES sending identity for one environment (T-1153): the domain identity with Easy DKIM, a custom MAIL FROM domain, a
# configuration set, and the inline policy the api and worker task roles carry to send. Everything is regional: the identity lives in
# the region of the provider this module is given. The DNS records live in the public zone in club-shared (modules/mail-records,
# `ses_identities`), so this module only reports what to publish (output `dns`). Nothing here applies until an operator runs terraform.

data "aws_partition" "current" {}
data "aws_region" "current" {}
data "aws_caller_identity" "current" {}

locals {
  mail_from_domain = "${var.mail_from_subdomain}.${var.domain}"
  ses_arn_prefix   = "arn:${data.aws_partition.current.partition}:ses:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}"
  # Built from names, not read from the resources, so the policy is known at plan time and the tests can read it.
  identity_arn          = "${local.ses_arn_prefix}:identity/${var.domain}"
  configuration_set_arn = "${local.ses_arn_prefix}:configuration-set/${var.name}"

  # Least privilege: SendEmail on this identity and this configuration set only (the adapter calls SESv2 SendEmail and nothing else),
  # and SendTextMessage on the origination identity ARNs the operator names. No wildcard resource, no other SES or SMS action.
  statements = concat(
    [{
      Sid      = "SendEmailFromTheClubIdentity"
      Effect   = "Allow"
      Action   = ["ses:SendEmail"]
      Resource = [local.identity_arn, local.configuration_set_arn]
    }],
    length(var.sms_resource_arns) == 0 ? [] : [{
      Sid      = "SendSmsFromTheOriginationIdentity"
      Effect   = "Allow"
      Action   = ["sms-voice:SendTextMessage"]
      Resource = var.sms_resource_arns
    }],
  )
}

resource "aws_sesv2_configuration_set" "this" {
  configuration_set_name = var.name

  reputation_options {
    reputation_metrics_enabled = true
  }

  sending_options {
    sending_enabled = true
  }

  suppression_options {
    suppressed_reasons = ["BOUNCE", "COMPLAINT"]
  }
}

resource "aws_sesv2_email_identity" "this" {
  email_identity         = var.domain
  configuration_set_name = aws_sesv2_configuration_set.this.configuration_set_name

  dkim_signing_attributes {
    next_signing_key_length = "RSA_2048_BIT"
  }
}

# USE_DEFAULT_VALUE: if the MAIL FROM MX is missing or removed, SES falls back to its own bounce domain and mail still goes out,
# aligned on DKIM alone, rather than being rejected. DMARC alignment stays relaxed (modules/mail-records).
resource "aws_sesv2_email_identity_mail_from_attributes" "this" {
  email_identity         = aws_sesv2_email_identity.this.email_identity
  behavior_on_mx_failure = "USE_DEFAULT_VALUE"
  mail_from_domain       = local.mail_from_domain
}

# Amazon SES sending identity for one environment (T-1153): the domain identity with Easy DKIM, a custom MAIL FROM domain, a
# configuration set, and the inline policy the api and worker task roles carry to send. Everything is regional: the identity lives in
# the region of the provider this module is given. The DNS records live in the public zone in club-shared (modules/mail-records,
# `ses_identities`), so this module only reports what to publish (output `dns`). Nothing here applies until an operator runs terraform.
#
# T-1318: with `existing_identity_arn` the identity belongs to someone else (prod's bpaybitach.com identity serves legacy systems too).
# The module then creates no identity, DKIM or MAIL FROM resource and reports no `dns`; it still creates ZuZ's own configuration set and
# grants send on the given ARN. Nothing here can change or destroy that identity: it is never in this module's state.

data "aws_partition" "current" {}
data "aws_region" "current" {}
data "aws_caller_identity" "current" {}

locals {
  own_identity     = var.existing_identity_arn == null
  domain           = var.domain == null ? "" : var.domain # null only when existing_identity_arn is set; the precondition below refuses the other cases
  mail_from_domain = local.own_identity ? "${var.mail_from_subdomain}.${local.domain}" : null
  ses_arn_prefix   = "arn:${data.aws_partition.current.partition}:ses:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}"
  # Built from names, not read from the resources, so the policy is known at plan time and the tests can read it.
  identity_arn          = local.own_identity ? "${local.ses_arn_prefix}:identity/${local.domain}" : var.existing_identity_arn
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

  lifecycle {
    # Exactly one way to name the identity: a domain this module creates, or an existing ARN it only sends from.
    precondition {
      condition     = (var.domain == null) == (var.existing_identity_arn != null)
      error_message = "Set domain (the module creates the identity) or existing_identity_arn (it only sends from an identity it does not manage), not both and not neither."
    }
    # SES identities are regional and SendEmail is authorised on the identity's ARN, so an ARN from another region would never match.
    precondition {
      condition     = var.existing_identity_arn == null || try(split(":", var.existing_identity_arn)[3] == data.aws_region.current.name, false)
      error_message = "existing_identity_arn must be in the region of this module's aws provider."
    }
  }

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

# T-1318: the identity gains a count, so a state that already holds it (staging's) moves it to index 0 instead of replacing it.
moved {
  from = aws_sesv2_email_identity.this
  to   = aws_sesv2_email_identity.this[0]
}

moved {
  from = aws_sesv2_email_identity_mail_from_attributes.this
  to   = aws_sesv2_email_identity_mail_from_attributes.this[0]
}

resource "aws_sesv2_email_identity" "this" {
  count                  = local.own_identity ? 1 : 0
  email_identity         = var.domain
  configuration_set_name = aws_sesv2_configuration_set.this.configuration_set_name

  dkim_signing_attributes {
    next_signing_key_length = "RSA_2048_BIT"
  }
}

# USE_DEFAULT_VALUE: if the MAIL FROM MX is missing or removed, SES falls back to its own bounce domain and mail still goes out,
# aligned on DKIM alone, rather than being rejected. DMARC alignment stays relaxed (modules/mail-records).
resource "aws_sesv2_email_identity_mail_from_attributes" "this" {
  count                  = local.own_identity ? 1 : 0
  email_identity         = aws_sesv2_email_identity.this[0].email_identity
  behavior_on_mx_failure = "USE_DEFAULT_VALUE"
  mail_from_domain       = local.mail_from_domain
}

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

# ---- T-1428: delivery events (T-1154 D4, D6, D10) -----------------------------------------------------------------------------------
# One encrypted SNS topic per provider, so the TopicArn the API pins names the provider. SES publishes through a configuration set event
# destination; End User Messaging through its own (the pinned provider has no resource for it: output eum_event_destination_command). The
# HTTPS subscriptions, dead-letter queues and alarms are the next slice (a second apply, after the api serves the routes). Everything is built
# from names, so every policy is known at plan time and the tests can read it. Nothing here sets a tag: the provider's default_tags carry Project = zuz (prod's fence needs
# it on the request at create).
locals {
  events  = var.delivery_events != null
  region  = data.aws_region.current.name
  account = data.aws_caller_identity.current.account_id
  # T-1428 review: EUM_CONFIGURATION_SET is a name or an ARN, but aws:SourceArn needs an ARN, so a name becomes one here (null stays null), in
  # eum_region (null: this module's region). The checks below refuse whatever comes out unless it is in this region and account and named zuz-*.
  eum_set = try(var.delivery_events.eum_configuration_set, null)
  eum_arn = local.eum_set == null ? null : (
    startswith(local.eum_set, "arn:") ? local.eum_set : "arn:${data.aws_partition.current.partition}:sms-voice:${coalesce(try(var.delivery_events.eum_region, null), data.aws_region.current.name)}:${data.aws_caller_identity.current.account_id}:configuration-set/${local.eum_set}"
  )

  # The one place the API's origin is split: https, a host and an optional port, nothing else.
  base_url_ok = local.events && can(regex("^https://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?$", var.delivery_events.endpoint_base_url))

  topics = !local.events ? {} : merge(
    { ses = { suffix = "ses-events", path = "/hooks/ses-events", principal = "ses.amazonaws.com", source_arn = local.configuration_set_arn } },
    local.eum_arn == null ? {} : { "eum-sms" = { suffix = "eum-sms-events", path = "/hooks/eum-sms-events", principal = "sms-voice.amazonaws.com", source_arn = local.eum_arn } },
  )
  topic_arn = { for k, t in local.topics : k => "arn:${data.aws_partition.current.partition}:sns:${local.region}:${local.account}:${var.name}-${t.suffix}" }

  key_arn = !local.events ? null : coalesce(try(var.delivery_events.kms_key_arn, null), try(aws_kms_key.events[0].arn, null))

  eum_types = ["TEXT_DELIVERED", "TEXT_SUCCESSFUL", "TEXT_QUEUED", "TEXT_PENDING", "TEXT_BLOCKED", "TEXT_TTL_EXPIRED", "TEXT_CARRIER_UNREACHABLE", "TEXT_INVALID", "TEXT_INVALID_MESSAGE", "TEXT_CARRIER_BLOCKED", "TEXT_UNREACHABLE", "TEXT_SPAM", "TEXT_UNKNOWN", "TEXT_PROTECT_BLOCKED"]

  # SES and End User Messaging may use the key for this account and their own configuration set only, and only to write the topic's messages (D10).
  key_policy = !local.events ? null : jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      [{
        Sid       = "AccountAdministration"
        Effect    = "Allow"
        Principal = { AWS = "arn:${data.aws_partition.current.partition}:iam::${local.account}:root" }
        Action    = "kms:*"
        Resource  = "*"
      }],
      [for s in concat(
        [{ sid = "SesUse", p = "ses.amazonaws.com", arn = local.configuration_set_arn }],
        local.eum_arn == null ? [] : [{ sid = "EndUserMessagingUse", p = "sms-voice.amazonaws.com", arn = local.eum_arn }],
        ) : {
        Sid       = s.sid
        Effect    = "Allow"
        Principal = { Service = s.p }
        Action    = ["kms:GenerateDataKey*", "kms:Decrypt"]
        Resource  = "*"
        Condition = { StringEquals = { "aws:SourceAccount" = local.account, "aws:SourceArn" = s.arn } }
      }],
    )
  })
}

# One resource carries the checks that are about the input, so a bad input fails the plan before anything is created.
resource "terraform_data" "delivery_events_checks" {
  count = local.events ? 1 : 0

  lifecycle {
    # Prod's tag and name fences (T-1313) judge SNS by a zuz-prod* name.
    precondition {
      condition     = startswith(var.name, "zuz-")
      error_message = "delivery_events needs a name that starts with zuz- (prod's fences allow SNS writes only on zuz-prod* names)."
    }
    precondition {
      condition     = local.base_url_ok
      error_message = "delivery_events.endpoint_base_url must be an https origin: a host and an optional port, no path, query, fragment or userinfo."
    }
    precondition {
      condition     = local.eum_arn == null || can(regex("^arn:aws[a-z-]*:sms-voice:${local.region}:${local.account}:configuration-set/zuz-[A-Za-z0-9_-]+$", local.eum_arn))
      error_message = "eum_configuration_set (as an ARN: a name is built into one in eum_region) must be a zuz-* End User Messaging configuration set in this module's region and account: the destination must publish to a topic in its own region, and prod's legacy fence allows sms-voice writes only on configuration-set/zuz-*."
    }
  }
}

resource "aws_kms_key" "events" {
  count = local.events && try(var.delivery_events.kms_key_arn, null) == null ? 1 : 0

  description             = "${var.name} delivery-event topics: SES and End User Messaging write, nobody else"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  policy                  = local.key_policy
}

resource "aws_kms_alias" "events" {
  count = length(aws_kms_key.events)

  name          = "alias/${var.name}-notify-events"
  target_key_id = aws_kms_key.events[0].key_id
}

resource "aws_sns_topic" "this" {
  for_each = local.topics

  name              = "${var.name}-${each.value.suffix}"
  kms_master_key_id = local.key_arn
  signature_version = 2
}

resource "aws_sns_topic_policy" "this" {
  for_each = local.topics

  arn = aws_sns_topic.this[each.key].arn
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "ServicePublishesFromItsOwnConfigurationSet"
      Effect    = "Allow"
      Principal = { Service = each.value.principal }
      Action    = "sns:Publish"
      Resource  = local.topic_arn[each.key]
      Condition = { StringEquals = { "aws:SourceAccount" = local.account, "aws:SourceArn" = each.value.source_arn } }
    }]
  })
}

resource "aws_sesv2_configuration_set_event_destination" "this" {
  count = local.events ? 1 : 0

  configuration_set_name = aws_sesv2_configuration_set.this.configuration_set_name
  event_destination_name = "${var.name}-events"

  event_destination {
    enabled              = true
    matching_event_types = ["DELIVERY", "BOUNCE", "COMPLAINT", "REJECT"]
    sns_destination {
      topic_arn = aws_sns_topic.this["ses"].arn
    }
  }

  # SES checks that it may publish when the destination is created.
  depends_on = [aws_sns_topic_policy.this]
}

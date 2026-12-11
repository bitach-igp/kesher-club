output "identity_arn" {
  description = "The identity ZuZ sends from: the one this module creates, or existing_identity_arn."
  value       = local.own_identity ? aws_sesv2_email_identity.this[0].arn : var.existing_identity_arn
}

output "configuration_set_name" {
  description = "Set the environment's ses_configuration_set to this."
  value       = aws_sesv2_configuration_set.this.configuration_set_name
}

# What the zone owner publishes: the shape of one entry of modules/mail-records `ses_identities`. The three Easy DKIM tokens are known
# only after the identity exists, so the first apply here comes before the records are written in club-shared.
output "dns" {
  description = "Null when existing_identity_arn is set: there is nothing for ZuZ to publish."
  value = local.own_identity ? {
    domain           = var.domain
    region           = data.aws_region.current.name
    mail_from_domain = local.mail_from_domain
    dkim_tokens      = aws_sesv2_email_identity.this[0].dkim_signing_attributes[0].tokens
  } : null
}

output "task_policy_json" {
  description = "Inline policy for the api and worker task roles (the ecs-service module's task_policy_json). Never for jit."
  value       = jsonencode({ Version = "2012-10-17", Statement = local.statements })
}

# T-1428. Built from names, so they are known at plan time and the env roots can filter them into the task env on the first apply.
output "ses_events_topic_arn" {
  description = "SES_EVENTS_TOPIC_ARN for the api task env. Null when delivery_events is null."
  value       = try(local.topic_arn["ses"], null)
}

output "eum_sms_events_topic_arn" {
  description = "EUM_EVENTS_TOPIC_ARN for the api task env. Null without an End User Messaging configuration set."
  value       = try(local.topic_arn["eum-sms"], null)
}

output "delivery_events_key_policy" {
  description = "The key policy the module renders: an operator creating the key by hand (prod, if zuz-deploy may not create a tagged key) gives it this policy, the tag Project = zuz and the alias, then passes its ARN as delivery_events.kms_key_arn."
  value       = local.key_policy
}

output "eum_event_destination_command" {
  description = "The pinned AWS provider has no End User Messaging event-destination resource, so an operator runs this once the SMS topic exists (and always in prod when the configuration set is on the send fence's list). Null without an End User Messaging configuration set."
  value = local.eum_arn == null ? null : join(" ", [
    "aws pinpoint-sms-voice-v2 create-event-destination --region ${local.region}",
    "--configuration-set-name ${element(split("/", local.eum_arn), 1)}",
    "--event-destination-name ${var.name}-events",
    "--matching-event-types ${join(" ", local.eum_types)}",
    "--sns-destination TopicArn=${local.topic_arn["eum-sms"]}",
  ])
}

output "eum_configuration_set_arn" {
  description = "The End User Messaging configuration set as an ARN (a name given to delivery_events.eum_configuration_set is built into one). Null without one."
  value       = local.eum_arn
}

output "delivery_retry_worst_case_s" {
  description = "The worst-case seconds SNS keeps retrying one message (checked at 3,000 s or less). Null when off."
  value       = local.events ? local.retry_worst_s : null
}

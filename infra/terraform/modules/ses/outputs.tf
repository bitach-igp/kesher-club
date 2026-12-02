output "identity_arn" {
  value = aws_sesv2_email_identity.this.arn
}

output "configuration_set_name" {
  description = "Set the environment's ses_configuration_set to this."
  value       = aws_sesv2_configuration_set.this.configuration_set_name
}

# What the zone owner publishes: the shape of one entry of modules/mail-records `ses_identities`. The three Easy DKIM tokens are known
# only after the identity exists, so the first apply here comes before the records are written in club-shared.
output "dns" {
  value = {
    domain           = var.domain
    region           = data.aws_region.current.name
    mail_from_domain = local.mail_from_domain
    dkim_tokens      = aws_sesv2_email_identity.this.dkim_signing_attributes[0].tokens
  }
}

output "task_policy_json" {
  description = "Inline policy for the api and worker task roles (the ecs-service module's task_policy_json). Never for jit."
  value       = jsonencode({ Version = "2012-10-17", Statement = local.statements })
}

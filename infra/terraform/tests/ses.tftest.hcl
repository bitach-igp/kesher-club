# Plan-mode checks for modules/ses (T-1153): the domain identity with Easy DKIM and a custom MAIL FROM, the configuration set, and the
# inline policy for the api and worker task roles (SendEmail on the identity and configuration set, SendTextMessage on the named
# origination identity, no wildcard).

mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = { partition = "aws", dns_suffix = "amazonaws.com" }
  }
  mock_data "aws_region" {
    defaults = { name = "il-central-1" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111" }
  }
}

variables {
  name   = "zuz-test"
  domain = "staging.zuzime.com"
}

run "identity_dkim_mail_from_and_configuration_set" {
  command = plan

  module {
    source = "./modules/ses"
  }

  assert {
    condition     = aws_sesv2_email_identity.this[0].email_identity == "staging.zuzime.com" && aws_sesv2_email_identity.this[0].dkim_signing_attributes[0].next_signing_key_length == "RSA_2048_BIT"
    error_message = "the identity is the domain, signed with Easy DKIM at 2048 bits"
  }

  assert {
    condition     = aws_sesv2_email_identity_mail_from_attributes.this[0].mail_from_domain == "mail.staging.zuzime.com" && aws_sesv2_email_identity_mail_from_attributes.this[0].behavior_on_mx_failure == "USE_DEFAULT_VALUE"
    error_message = "the custom MAIL FROM is a subdomain of the identity and falls back to SES's own rather than rejecting"
  }

  assert {
    condition     = aws_sesv2_configuration_set.this.configuration_set_name == "zuz-test" && aws_sesv2_configuration_set.this.sending_options[0].sending_enabled == true
    error_message = "the configuration set carries the environment name and sends"
  }
}

run "the_email_policy_names_the_identity_and_the_configuration_set_and_nothing_else" {
  command = plan

  module {
    source = "./modules/ses"
  }

  assert {
    condition     = length(jsondecode(output.task_policy_json).Statement) == 1
    error_message = "without SMS ARNs the policy has one statement"
  }

  assert {
    condition     = toset(jsondecode(output.task_policy_json).Statement[0].Action) == toset(["ses:SendEmail"])
    error_message = "the only SES action is SendEmail"
  }

  assert {
    condition     = toset(jsondecode(output.task_policy_json).Statement[0].Resource) == toset(["arn:aws:ses:il-central-1:111111111111:identity/staging.zuzime.com", "arn:aws:ses:il-central-1:111111111111:configuration-set/zuz-test"])
    error_message = "SendEmail is scoped to the identity and the configuration set"
  }

  assert {
    condition     = !strcontains(output.task_policy_json, "*") && !strcontains(output.task_policy_json, "sms-voice")
    error_message = "no wildcard, and no SMS permission unless ARNs are given"
  }
}

run "sms_permission_is_on_the_named_origination_identity_only" {
  command = plan

  module {
    source = "./modules/ses"
  }

  variables {
    sms_resource_arns = ["arn:aws:sms-voice:il-central-1:111111111111:pool/pool-0123456789abcdef0123456789abcdef"]
  }

  assert {
    condition     = length(jsondecode(output.task_policy_json).Statement) == 2 && toset(jsondecode(output.task_policy_json).Statement[1].Action) == toset(["sms-voice:SendTextMessage"])
    error_message = "a second statement grants SendTextMessage"
  }

  assert {
    condition     = toset(jsondecode(output.task_policy_json).Statement[1].Resource) == toset(var.sms_resource_arns) && !strcontains(output.task_policy_json, "*")
    error_message = "SendTextMessage is scoped to the named ARNs, never a wildcard"
  }
}

run "refuses_a_wildcard_sms_resource_and_a_bad_domain_and_a_dotted_label" {
  command = plan

  module {
    source = "./modules/ses"
  }

  variables {
    sms_resource_arns   = ["*"]
    domain              = "Not A Domain"
    mail_from_subdomain = "a.b"
  }

  expect_failures = [var.sms_resource_arns, var.domain, var.mail_from_subdomain]
}

# T-1318: an identity that already exists (prod's, shared with legacy systems) comes in by ARN. The module plans nothing for it.
run "an_existing_identity_is_sent_from_and_never_planned" {
  command = plan

  module {
    source = "./modules/ses"
  }

  variables {
    domain                = null
    existing_identity_arn = "arn:aws:ses:il-central-1:111111111111:identity/shared.example.com"
    sms_resource_arns     = ["arn:aws:sms-voice:il-central-1:111111111111:phone-number/phone-0123456789abcdef0123456789abcdef"]
  }

  assert {
    condition     = length(aws_sesv2_email_identity.this) == 0 && length(aws_sesv2_email_identity_mail_from_attributes.this) == 0
    error_message = "no identity, no DKIM (an attribute of the identity) and no MAIL FROM resource is planned for an existing identity"
  }

  assert {
    condition     = output.dns == null
    error_message = "there is nothing to publish for an identity ZuZ does not manage"
  }

  assert {
    condition     = aws_sesv2_configuration_set.this.configuration_set_name == "zuz-test"
    error_message = "ZuZ still has its own configuration set"
  }

  assert {
    condition     = toset(jsondecode(output.task_policy_json).Statement[0].Resource) == toset(["arn:aws:ses:il-central-1:111111111111:identity/shared.example.com", "arn:aws:ses:il-central-1:111111111111:configuration-set/zuz-test"])
    error_message = "SendEmail is scoped to exactly the given ARN and ZuZ's configuration set"
  }

  assert {
    condition     = toset(jsondecode(output.task_policy_json).Statement[0].Action) == toset(["ses:SendEmail"]) && !strcontains(output.task_policy_json, "*")
    error_message = "send only, no wildcard"
  }

  assert {
    condition     = toset(jsondecode(output.task_policy_json).Statement[1].Resource) == toset(var.sms_resource_arns)
    error_message = "the SMS grant is unchanged"
  }
}

run "an_existing_identity_and_a_domain_to_create_is_refused" {
  command = plan

  module {
    source = "./modules/ses"
  }

  variables {
    existing_identity_arn = "arn:aws:ses:il-central-1:111111111111:identity/shared.example.com"
  }

  expect_failures = [aws_sesv2_configuration_set.this]
}

run "neither_an_existing_identity_nor_a_domain_is_refused" {
  command = plan

  module {
    source = "./modules/ses"
  }

  variables {
    domain = null
  }

  expect_failures = [aws_sesv2_configuration_set.this]
}

run "an_existing_identity_in_another_region_or_with_a_wildcard_is_refused" {
  command = plan

  module {
    source = "./modules/ses"
  }

  variables {
    domain                = null
    existing_identity_arn = "arn:aws:ses:us-east-1:111111111111:identity/shared.example.com"
  }

  expect_failures = [aws_sesv2_configuration_set.this]
}

run "a_wildcard_existing_identity_arn_is_refused" {
  command = plan

  module {
    source = "./modules/ses"
  }

  variables {
    domain                = null
    existing_identity_arn = "arn:aws:ses:il-central-1:111111111111:identity/*"
  }

  expect_failures = [var.existing_identity_arn]
}

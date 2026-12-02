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
  name   = "kesher-test"
  domain = "staging.kesher.club"
}

run "identity_dkim_mail_from_and_configuration_set" {
  command = plan

  module {
    source = "./modules/ses"
  }

  assert {
    condition     = aws_sesv2_email_identity.this.email_identity == "staging.kesher.club" && aws_sesv2_email_identity.this.dkim_signing_attributes[0].next_signing_key_length == "RSA_2048_BIT"
    error_message = "the identity is the domain, signed with Easy DKIM at 2048 bits"
  }

  assert {
    condition     = aws_sesv2_email_identity_mail_from_attributes.this.mail_from_domain == "mail.staging.kesher.club" && aws_sesv2_email_identity_mail_from_attributes.this.behavior_on_mx_failure == "USE_DEFAULT_VALUE"
    error_message = "the custom MAIL FROM is a subdomain of the identity and falls back to SES's own rather than rejecting"
  }

  assert {
    condition     = aws_sesv2_configuration_set.this.configuration_set_name == "kesher-test" && aws_sesv2_configuration_set.this.sending_options[0].sending_enabled == true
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
    condition     = toset(jsondecode(output.task_policy_json).Statement[0].Resource) == toset(["arn:aws:ses:il-central-1:111111111111:identity/staging.kesher.club", "arn:aws:ses:il-central-1:111111111111:configuration-set/kesher-test"])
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

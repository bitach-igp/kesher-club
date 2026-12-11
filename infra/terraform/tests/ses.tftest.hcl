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

# T-1428 review (card T2): the topics and the key take Project = zuz at create from the provider's default_tags, which is what prod's
# TagRequiredOnCreate judges. A mocked provider has no default_tags, so this one run uses the real provider offline (fake keys, no credential,
# account or metadata calls; the three data sources are overridden) and reads tags_all from the plan. Prod's own `aws.ses` provider carrying
# `default_tags { tags = local.tags }` is pinned by prod-legacy-fence.tftest.hcl.
provider "aws" {
  alias                       = "tagged"
  region                      = "il-central-1"
  access_key                  = "mock"
  secret_key                  = "mock"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
  skip_region_validation      = true
  default_tags {
    tags = { Project = "zuz" }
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

# ---- T-1428: delivery events (T-1154 slice 6). Plan only; the names, policies and ARNs are built from names, so they are known here. ----

run "delivery_events_off_plans_nothing_new" {
  command = plan

  module {
    source = "./modules/ses"
  }

  assert {
    condition     = length(aws_sns_topic.this) == 0 && length(aws_sns_topic_policy.this) == 0 && length(aws_kms_key.events) == 0 && length(aws_sesv2_configuration_set_event_destination.this) == 0
    error_message = "with delivery_events null nothing is planned: no topic, policy, key or destination"
  }

  assert {
    condition     = output.ses_events_topic_arn == null && output.eum_sms_events_topic_arn == null && output.delivery_events_key_policy == null && output.eum_event_destination_command == null
    error_message = "the new outputs are null when off"
  }
}

run "ses_topic_is_encrypted_policy_bound_to_the_configuration_set_and_destination_has_four_types" {
  command = plan

  module {
    source = "./modules/ses"
  }

  variables {
    delivery_events = { endpoint_base_url = "https://api.staging.zuzime.com" }
  }

  assert {
    condition     = length(aws_sns_topic.this) == 1 && aws_sns_topic.this["ses"].name == "zuz-test-ses-events" && aws_sns_topic.this["ses"].signature_version == 2
    error_message = "one topic, named <name>-ses-events, signature version 2"
  }

  assert {
    condition     = length(aws_kms_key.events) == 1 && aws_kms_key.events[0].enable_key_rotation == true && aws_kms_alias.events[0].name == "alias/zuz-test-notify-events"
    error_message = "the module creates a customer-managed key with rotation and the alias"
  }

  assert {
    condition     = length(jsondecode(aws_sns_topic_policy.this["ses"].policy).Statement) == 1 && jsondecode(aws_sns_topic_policy.this["ses"].policy).Statement[0].Principal == { Service = "ses.amazonaws.com" } && jsondecode(aws_sns_topic_policy.this["ses"].policy).Statement[0].Action == "sns:Publish"
    error_message = "the topic policy has one statement: ses.amazonaws.com may sns:Publish, nobody else"
  }

  assert {
    condition     = jsondecode(aws_sns_topic_policy.this["ses"].policy).Statement[0].Condition == { StringEquals = { "aws:SourceAccount" = "111111111111", "aws:SourceArn" = "arn:aws:ses:il-central-1:111111111111:configuration-set/zuz-test" } }
    error_message = "publishing needs aws:SourceAccount this account and aws:SourceArn the module's own configuration set"
  }

  assert {
    condition     = jsondecode(aws_sns_topic_policy.this["ses"].policy).Statement[0].Resource == "arn:aws:sns:il-central-1:111111111111:zuz-test-ses-events"
    error_message = "the statement is on the topic"
  }

  assert {
    condition     = aws_sesv2_configuration_set_event_destination.this[0].configuration_set_name == "zuz-test" && toset(aws_sesv2_configuration_set_event_destination.this[0].event_destination[0].matching_event_types) == toset(["DELIVERY", "BOUNCE", "COMPLAINT", "REJECT"]) && aws_sesv2_configuration_set_event_destination.this[0].event_destination[0].enabled == true
    error_message = "the destination is on the module's configuration set, enabled, with exactly the four event types (never OPEN, CLICK or SUBSCRIPTION)"
  }

  assert {
    condition     = output.ses_events_topic_arn == "arn:aws:sns:il-central-1:111111111111:zuz-test-ses-events" && output.eum_sms_events_topic_arn == null && output.eum_event_destination_command == null
    error_message = "the SES topic ARN is an output, known at plan time; there is no SMS topic without an EUM configuration set"
  }
}

run "the_key_policy_lets_ses_and_end_user_messaging_use_the_key_for_this_account_and_their_own_set_only" {
  command = plan

  module {
    source = "./modules/ses"
  }

  variables {
    delivery_events = { endpoint_base_url = "https://api.staging.zuzime.com", eum_configuration_set = "zuz-test-sms" }
  }

  assert {
    condition     = toset([for s in jsondecode(output.delivery_events_key_policy).Statement : s.Sid]) == toset(["AccountAdministration", "SesUse", "EndUserMessagingUse"])
    error_message = "the key policy has the account root and the two service statements, nothing else"
  }

  assert {
    condition     = [for s in jsondecode(output.delivery_events_key_policy).Statement : s if s.Sid == "AccountAdministration"][0].Principal == { AWS = "arn:aws:iam::111111111111:root" }
    error_message = "administration is the account root"
  }

  assert {
    condition     = alltrue([for s in jsondecode(output.delivery_events_key_policy).Statement : toset(s.Action) == toset(["kms:GenerateDataKey*", "kms:Decrypt"]) if s.Sid != "AccountAdministration"])
    error_message = "each service may only GenerateDataKey and Decrypt"
  }

  assert {
    condition     = [for s in jsondecode(output.delivery_events_key_policy).Statement : s if s.Sid == "SesUse"][0].Condition == { StringEquals = { "aws:SourceAccount" = "111111111111", "aws:SourceArn" = "arn:aws:ses:il-central-1:111111111111:configuration-set/zuz-test" } } && [for s in jsondecode(output.delivery_events_key_policy).Statement : s if s.Sid == "SesUse"][0].Principal == { Service = "ses.amazonaws.com" }
    error_message = "SES: aws:SourceAccount this account and aws:SourceArn the module's configuration set"
  }

  assert {
    condition     = [for s in jsondecode(output.delivery_events_key_policy).Statement : s if s.Sid == "EndUserMessagingUse"][0].Condition == { StringEquals = { "aws:SourceAccount" = "111111111111", "aws:SourceArn" = "arn:aws:sms-voice:il-central-1:111111111111:configuration-set/zuz-test-sms" } } && [for s in jsondecode(output.delivery_events_key_policy).Statement : s if s.Sid == "EndUserMessagingUse"][0].Principal == { Service = "sms-voice.amazonaws.com" }
    error_message = "End User Messaging: aws:SourceAccount this account and aws:SourceArn its configuration set"
  }
}

run "without_an_eum_set_the_key_policy_has_no_sms_statement" {
  command = plan

  module {
    source = "./modules/ses"
  }

  variables {
    delivery_events = { endpoint_base_url = "https://api.staging.zuzime.com" }
  }

  assert {
    condition     = toset([for s in jsondecode(output.delivery_events_key_policy).Statement : s.Sid]) == toset(["AccountAdministration", "SesUse"])
    error_message = "no End User Messaging statement without a configuration set to bind it to"
  }
}

run "an_eum_name_is_built_into_an_arn_in_the_module_region_and_an_arn_passes_through_and_null_stays_null" {
  command = plan

  module {
    source = "./modules/ses"
  }

  variables {
    delivery_events = { endpoint_base_url = "https://api.staging.zuzime.com", eum_configuration_set = "zuz-test-sms" }
  }

  assert {
    condition     = output.eum_configuration_set_arn == "arn:aws:sms-voice:il-central-1:111111111111:configuration-set/zuz-test-sms" && output.eum_sms_events_topic_arn != null
    error_message = "a name becomes arn:<partition>:sms-voice:<region>:<account>:configuration-set/<name> and the SMS topic exists"
  }
}

run "an_eum_name_with_another_eum_region_is_refused" {
  command = plan

  module {
    source = "./modules/ses"
  }

  variables {
    delivery_events = { endpoint_base_url = "https://api.staging.zuzime.com", eum_configuration_set = "zuz-test-sms", eum_region = "eu-west-1" }
  }

  expect_failures = [terraform_data.delivery_events_checks]
}

run "an_eum_arn_passes_through_unchanged" {
  command = plan

  module {
    source = "./modules/ses"
  }

  variables {
    delivery_events = { endpoint_base_url = "https://api.staging.zuzime.com", eum_configuration_set = "arn:aws:sms-voice:il-central-1:111111111111:configuration-set/zuz-other" }
  }

  assert {
    condition     = output.eum_configuration_set_arn == "arn:aws:sms-voice:il-central-1:111111111111:configuration-set/zuz-other"
    error_message = "an ARN is used as given"
  }
}

run "an_unset_eum_set_stays_null_and_plans_no_sms_topic" {
  command = plan

  module {
    source = "./modules/ses"
  }

  variables {
    delivery_events = { endpoint_base_url = "https://api.staging.zuzime.com" }
  }

  assert {
    condition     = output.eum_configuration_set_arn == null && output.eum_sms_events_topic_arn == null && length(aws_sns_topic.this) == 1
    error_message = "null stays null: one topic, no SMS topic"
  }
}

run "an_eum_configuration_set_adds_its_topic_bound_to_its_arn_and_the_operator_command" {
  command = plan

  module {
    source = "./modules/ses"
  }

  variables {
    delivery_events = {
      endpoint_base_url     = "https://api.staging.zuzime.com"
      eum_configuration_set = "arn:aws:sms-voice:il-central-1:111111111111:configuration-set/zuz-test-sms"
    }
  }

  assert {
    condition     = aws_sns_topic.this["eum-sms"].name == "zuz-test-eum-sms-events" && aws_sns_topic.this["eum-sms"].signature_version == 2
    error_message = "the second topic is named <name>-eum-sms-events"
  }

  assert {
    condition     = jsondecode(aws_sns_topic_policy.this["eum-sms"].policy).Statement[0].Principal == { Service = "sms-voice.amazonaws.com" } && jsondecode(aws_sns_topic_policy.this["eum-sms"].policy).Statement[0].Condition == { StringEquals = { "aws:SourceAccount" = "111111111111", "aws:SourceArn" = "arn:aws:sms-voice:il-central-1:111111111111:configuration-set/zuz-test-sms" } } && length(jsondecode(aws_sns_topic_policy.this["eum-sms"].policy).Statement) == 1
    error_message = "sms-voice.amazonaws.com may publish with both source conditions, bound to the EUM configuration set ARN"
  }

  assert {
    condition     = output.eum_sms_events_topic_arn == "arn:aws:sns:il-central-1:111111111111:zuz-test-eum-sms-events"
    error_message = "the SMS topic ARN is an output"
  }

  # The pinned provider (~> 5.80) has no End User Messaging event-destination resource, so the destination is the operator's command.
  assert {
    condition     = strcontains(output.eum_event_destination_command, "aws pinpoint-sms-voice-v2 create-event-destination") && strcontains(output.eum_event_destination_command, "--configuration-set-name zuz-test-sms") && strcontains(output.eum_event_destination_command, "TopicArn=arn:aws:sns:il-central-1:111111111111:zuz-test-eum-sms-events") && strcontains(output.eum_event_destination_command, "TEXT_DELIVERED") && strcontains(output.eum_event_destination_command, "TEXT_PROTECT_BLOCKED")
    error_message = "the command names the configuration set, the SMS topic and the TEXT_* types"
  }

  assert {
    condition     = !strcontains(output.eum_event_destination_command, "OPEN") && !strcontains(output.eum_event_destination_command, "CLICK") && !strcontains(output.eum_event_destination_command, "SUBSCRIPTION") && !strcontains(output.eum_event_destination_command, "ALL")
    error_message = "no OPEN, CLICK, SUBSCRIPTION or ALL anywhere"
  }
}

run "an_eum_arn_in_another_region_is_refused" {
  command = plan

  module {
    source = "./modules/ses"
  }

  variables {
    delivery_events = {
      endpoint_base_url     = "https://api.staging.zuzime.com"
      eum_configuration_set = "arn:aws:sms-voice:eu-west-1:111111111111:configuration-set/zuz-test-sms"
    }
  }

  expect_failures = [terraform_data.delivery_events_checks]
}

run "an_eum_arn_in_another_account_is_refused" {
  command = plan

  module {
    source = "./modules/ses"
  }

  variables {
    delivery_events = {
      endpoint_base_url     = "https://api.staging.zuzime.com"
      eum_configuration_set = "arn:aws:sms-voice:il-central-1:222222222222:configuration-set/zuz-test-sms"
    }
  }

  expect_failures = [terraform_data.delivery_events_checks]
}

run "an_eum_configuration_set_without_a_zuz_name_is_refused" {
  command = plan

  module {
    source = "./modules/ses"
  }

  variables {
    delivery_events = {
      endpoint_base_url     = "https://api.staging.zuzime.com"
      eum_configuration_set = "arn:aws:sms-voice:il-central-1:111111111111:configuration-set/legacy-sms"
    }
  }

  expect_failures = [terraform_data.delivery_events_checks]
}

run "an_http_base_url_is_refused" {
  command = plan

  module {
    source = "./modules/ses"
  }

  variables {
    delivery_events = { endpoint_base_url = "http://api.staging.zuzime.com" }
  }

  expect_failures = [terraform_data.delivery_events_checks]
}

run "a_base_url_with_a_path_is_refused" {
  command = plan

  module {
    source = "./modules/ses"
  }

  variables {
    delivery_events = { endpoint_base_url = "https://api.staging.zuzime.com/v1" }
  }

  expect_failures = [terraform_data.delivery_events_checks]
}

run "a_base_url_with_userinfo_is_refused" {
  command = plan

  module {
    source = "./modules/ses"
  }

  variables {
    delivery_events = { endpoint_base_url = "https://user:secret@api.staging.zuzime.com" }
  }

  expect_failures = [terraform_data.delivery_events_checks]
}

run "a_supplied_key_is_used_and_no_key_is_created_and_prod_names_fit_the_fence" {
  command = plan

  module {
    source = "./modules/ses"
  }

  variables {
    name = "zuz-prod"
    delivery_events = {
      endpoint_base_url     = "https://api.zuzime.com"
      eum_configuration_set = "arn:aws:sms-voice:il-central-1:111111111111:configuration-set/zuz-prod"
      kms_key_arn           = "arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000000"
    }
  }

  assert {
    condition     = length(aws_kms_key.events) == 0 && length(aws_kms_alias.events) == 0
    error_message = "with kms_key_arn the module creates no key and no alias"
  }

  assert {
    condition     = alltrue([for t in aws_sns_topic.this : t.kms_master_key_id == "arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000000"])
    error_message = "both topics use the supplied key"
  }

  assert {
    condition     = aws_sns_topic.this["ses"].name == "zuz-prod-ses-events" && aws_sns_topic.this["eum-sms"].name == "zuz-prod-eum-sms-events"
    error_message = "prod's topics are zuz-prod-ses-events and zuz-prod-eum-sms-events, inside NameSns's zuz-prod*"
  }

  assert {
    condition     = output.delivery_events_key_policy != null
    error_message = "the key policy is still rendered, for an operator who creates the key by hand"
  }
}

run "a_name_without_the_zuz_prefix_is_refused" {
  command = plan

  module {
    source = "./modules/ses"
  }

  variables {
    name            = "staging-x"
    delivery_events = { endpoint_base_url = "https://api.staging.zuzime.com" }
  }

  expect_failures = [terraform_data.delivery_events_checks]
}

# The env roots pass the ARNs to the task env next to the configuration set, and build the EUM ARN the same way (a name or an ARN).
run "both_env_roots_wire_the_topic_arns_into_the_task_env" {
  command = plan

  module {
    source = "./modules/ses"
  }

  assert {
    condition = var.name != "" && alltrue(flatten([
      for e in ["staging", "prod"] : [
        strcontains(file("${path.module}/../../envs/${e}/main.tf"), "SES_EVENTS_TOPIC_ARN = one(module.ses[*].ses_events_topic_arn)"),
        strcontains(file("${path.module}/../../envs/${e}/main.tf"), "EUM_EVENTS_TOPIC_ARN = one(module.ses[*].eum_sms_events_topic_arn)"),
      ]
    ]))
    error_message = "staging and prod pass SES_EVENTS_TOPIC_ARN and EUM_EVENTS_TOPIC_ARN to the task env"
  }
}

run "the_topics_and_the_key_carry_project_zuz_at_create" {
  command = plan

  module {
    source = "./modules/ses"
  }

  providers = {
    aws = aws.tagged
  }

  override_data {
    target = data.aws_partition.current
    values = { partition = "aws", dns_suffix = "amazonaws.com" }
  }

  override_data {
    target = data.aws_region.current
    values = { name = "il-central-1" }
  }

  override_data {
    target = data.aws_caller_identity.current
    values = { account_id = "111111111111" }
  }

  variables {
    delivery_events = { endpoint_base_url = "https://api.staging.zuzime.com", eum_configuration_set = "zuz-test-sms" }
  }

  assert {
    condition     = aws_sns_topic.this["ses"].tags_all["Project"] == "zuz" && aws_sns_topic.this["eum-sms"].tags_all["Project"] == "zuz" && aws_kms_key.events[0].tags_all["Project"] == "zuz"
    error_message = "both topics and the key are tagged Project = zuz at create (tags_all), as TagRequiredOnCreate needs"
  }

  assert {
    condition     = aws_sns_topic.this["ses"].tags == null && aws_kms_key.events[0].tags == null
    error_message = "the module sets no tag of its own: the provider's default_tags are the only source"
  }
}

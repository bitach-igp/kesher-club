# T-0026: staging and prod run one api, jit and worker service per market (Zvi, 2026-10-19), all from the
# same image tag with MARKET set to the service's own market, on per-market hosts behind the existing
# ALBs. The database, KMS keys and secrets stay shared. Providers are mocked, so nothing reaches AWS. A
# mocked plan cannot know the ACM validation records a real plan would, so each root first applies its
# certificate alone (against the mocks), the way a first real apply would converge with -target.

# ARNs are validated at plan time, so the partition, region and account the mocks return must be real-looking.
mock_provider "aws" {
  mock_resource "aws_acm_certificate" {
    defaults = { arn = "arn:aws:acm:il-central-1:111111111111:certificate/00000000-0000-0000-0000-000000000000" }
  }
  mock_resource "aws_acm_certificate_validation" {
    defaults = { certificate_arn = "arn:aws:acm:il-central-1:111111111111:certificate/00000000-0000-0000-0000-000000000000" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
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

mock_provider "aws" {
  alias = "dr"
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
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

# The SES alias provider (T-1153): ses_enabled is false here, so nothing uses it, but the root declares it and an unmocked alias would
# look for real credentials.
mock_provider "aws" {
  alias = "ses"
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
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

mock_provider "aws" {
  alias = "dns"
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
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

# A real plan knows the database's security group from state; a mocked one has to be told.
override_module {
  target = module.rds
  outputs = {
    address                = "kesher.cluster-0000.il-central-1.rds.amazonaws.com"
    port                   = 5432
    database_name          = "club"
    security_group_id      = "sg-0000000000000000d"
    instance_arn           = "arn:aws:rds:il-central-1:111111111111:db:kesher"
    instance_identifier    = "kesher"
    master_user_secret_arn = "arn:aws:secretsmanager:il-central-1:111111111111:secret:rds-master-AbCdEf"
    replica_address        = null
  }
}

# The alarms module is exercised on its own (alarms.tftest.hcl); here only its inputs are checked.
override_module {
  target = module.alarms
  outputs = {
    pages_topic_arn    = "arn:aws:sns:il-central-1:111111111111:kesher-pages"
    tickets_topic_arn  = "arn:aws:sns:il-central-1:111111111111:kesher-tickets"
    kms_key_arn        = "arn:aws:kms:il-central-1:111111111111:key/00000000-0000-0000-0000-000000000000"
    dashboard_names    = ["kesher-money-path", "kesher-infrastructure"]
    alarm_descriptions = []
  }
}

variables {
  account_id              = "111111111111"
  shared_account_id       = "222222222222"
  hosted_zone_id          = "Z0000000000000000000"
  ecr_registry            = "222222222222.dkr.ecr.il-central-1.amazonaws.com"
  image_tag               = "abc1234"
  locked_backup_vault_arn = "arn:aws:backup:il-central-1:222222222222:backup-vault:kesher-locked"
  temporal_address        = "temporal.kesher.internal:7233"
  temporal_namespace      = "kesher"
  webhook_provider_cidrs  = ["198.51.100.0/24"]
  admin_oidc_issuer       = "https://identitycenter.example/oidc"
  admin_oidc_client_id    = "kesher-admin"
  admin_oidc_jwks_url     = "https://identitycenter.example/oidc/keys"
  pager_endpoint          = "https://events.pager.example/integration/test/enqueue"
}

run "staging_certificate" {
  command = apply

  module {
    source = "./envs/staging"
  }

  plan_options {
    target = [aws_acm_certificate.this]
  }
}

run "staging_runs_one_service_per_market" {
  command = plan

  module {
    source = "./envs/staging"
  }

  assert {
    condition     = toset(keys(module.api)) == toset(["il", "us"]) && toset(keys(module.jit)) == toset(["il", "us"]) && toset(keys(module.worker)) == toset(["il", "us"])
    error_message = "staging needs one api, jit and worker service for each of IL and US"
  }

  assert {
    condition     = alltrue([for m in values(module.jit) : startswith(m.environment["DATABASE_URL"], "postgres://club_jit@")]) && alltrue([for m in values(module.api) : startswith(m.environment["DATABASE_URL"], "postgres://club_app@")])
    error_message = "T-0045: the jit service connects as club_jit and the api as club_app"
  }

  assert {
    condition     = alltrue(flatten([for svc in [module.api, module.jit, module.worker] : [for k, m in svc : m.environment["MARKET"] == upper(k)]]))
    error_message = "each service's MARKET must be its own market"
  }

  assert {
    condition     = toset([for m in values(module.api) : m.image]) == toset(["222222222222.dkr.ecr.il-central-1.amazonaws.com/kesher/api:abc1234"]) && toset([for m in values(module.jit) : m.image]) == toset(["222222222222.dkr.ecr.il-central-1.amazonaws.com/kesher/api:abc1234"]) && toset([for m in values(module.worker) : m.image]) == toset(["222222222222.dkr.ecr.il-central-1.amazonaws.com/kesher/worker:abc1234"])
    error_message = "both markets run the same image and tag"
  }

  assert {
    condition     = module.api["il"].environment["DATABASE_URL"] == module.api["us"].environment["DATABASE_URL"] && module.worker["il"].environment["TOKEN_ISSUER"] == module.worker["us"].environment["TOKEN_ISSUER"]
    error_message = "the markets share one database and one token issuer"
  }

  assert {
    condition     = toset(keys(aws_route53_record.alb)) == toset(["api-il.staging.kesher.example", "api-us.staging.kesher.example", "jit-il.staging.kesher.example", "jit-us.staging.kesher.example", "webhooks-il.staging.kesher.example", "webhooks-us.staging.kesher.example"])
    error_message = "the API, JIT and webhook hosts are per market"
  }

  assert {
    condition     = flatten([for c in aws_lb_listener_rule.webhooks["us"].condition : [for h in c.host_header : tolist(h.values)]]) == ["webhooks-us.staging.kesher.example"] && aws_lb_listener_rule.webhooks["us"].priority != aws_lb_listener_rule.webhooks["il"].priority
    error_message = "the US providers' webhooks land on the US host"
  }

  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.db_from_services) == 6
    error_message = "every per-market service reaches the one shared database"
  }

  # T-0047: the console runs as a service from its own image. The ALB attachment (host, priority, health path) lives in
  # the ecs-service module's listener rule, which a root test cannot read; only the image and settings are asserted here.
  assert {
    condition     = module.console.image == "222222222222.dkr.ecr.il-central-1.amazonaws.com/kesher/console:abc1234" && module.console.environment["CONSOLE_ENVIRONMENT"] == "staging" && module.console.environment["CONSOLE_API_URL"] == "https://api-il-internal.staging.kesher.example/v1" && module.console.environment["CONSOLE_API_URL"] != "https://api-il.staging.kesher.example/v1"
    error_message = "T-0047: staging runs the console from kesher/console:<tag> with CONSOLE_ENVIRONMENT=staging and CONSOLE_API_URL on the internal API host, not the public one (T-0069)"
  }

  # T-0069: the host the console calls is served by the internal ALB's own rule, to the IL API service only, and the record is not one of the
  # public API hosts (which resolve to the internet-facing ALB).
  assert {
    condition     = flatten([for c in aws_lb_listener_rule.api_internal.condition : [for h in c.host_header : tolist(h.values)]]) == ["api-il-internal.staging.kesher.example"] && !contains(keys(aws_route53_record.alb), "api-il-internal.staging.kesher.example") && aws_route53_record.api_internal.name == "api-il-internal.staging.kesher.example"
    error_message = "T-0069: the internal API host has its own listener rule and DNS record, apart from the public API hosts"
  }

  # T-0069: the internal ALB admits exactly one security group (the console's, an id unknown at plan time here: module.console is not
  # overridden) and no VPC-wide rule.
  assert {
    condition     = module.internal_alb.security_group_ingress_rule_count == 1 && !module.internal_alb.vpc_cidr_ingress
    error_message = "T-0069: the internal ALB admits the console's security group and not the whole VPC"
  }

  assert {
    condition     = aws_vpc_security_group_ingress_rule.api_il_from_internal_alb.from_port == 3000 && aws_vpc_security_group_ingress_rule.api_il_from_internal_alb.to_port == 3000
    error_message = "T-0069: the IL API tasks admit the internal ALB on the container port"
  }
}

run "prod_certificate" {
  command = apply

  module {
    source = "./envs/prod"
  }

  plan_options {
    target = [aws_acm_certificate.this]
  }
}

run "prod_runs_one_service_per_market" {
  command = plan

  module {
    source = "./envs/prod"
  }

  assert {
    condition     = alltrue([for m in values(module.jit) : startswith(m.environment["DATABASE_URL"], "postgres://club_jit@")]) && alltrue([for m in values(module.api) : startswith(m.environment["DATABASE_URL"], "postgres://club_app@")])
    error_message = "T-0045: the jit service connects as club_jit and the api as club_app"
  }

  assert {
    condition     = toset(keys(module.api)) == toset(["il", "us"]) && toset(keys(module.jit)) == toset(["il", "us"]) && toset(keys(module.worker)) == toset(["il", "us"])
    error_message = "prod needs one api, jit and worker service for each of IL and US"
  }

  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.db_from_services) == 6
    error_message = "every per-market service reaches the one shared database"
  }

  # T-0047: as staging.
  assert {
    condition     = module.console.environment["CONSOLE_ENVIRONMENT"] == "production" && module.console.image == "222222222222.dkr.ecr.il-central-1.amazonaws.com/kesher/console:abc1234" && module.console.environment["CONSOLE_API_URL"] == "https://api-il-internal.kesher.example/v1" && module.console.environment["CONSOLE_API_URL"] != "https://api-il.kesher.example/v1"
    error_message = "T-0047: prod runs the console from kesher/console:<tag> with CONSOLE_ENVIRONMENT=production and CONSOLE_API_URL on the internal API host, not the public one (T-0069)"
  }

  # T-0069: the host the console calls is served by the internal ALB's own rule, to the IL API service only, and the record is not one of the
  # public API hosts (which resolve to the internet-facing ALB).
  assert {
    condition     = flatten([for c in aws_lb_listener_rule.api_internal.condition : [for h in c.host_header : tolist(h.values)]]) == ["api-il-internal.kesher.example"] && !contains(keys(aws_route53_record.alb), "api-il-internal.kesher.example") && aws_route53_record.api_internal.name == "api-il-internal.kesher.example"
    error_message = "T-0069: the internal API host has its own listener rule and DNS record, apart from the public API hosts"
  }

  # T-0069: the internal ALB admits exactly one security group (the console's, an id unknown at plan time here: module.console is not
  # overridden) and no VPC-wide rule.
  assert {
    condition     = module.internal_alb.security_group_ingress_rule_count == 1 && !module.internal_alb.vpc_cidr_ingress
    error_message = "T-0069: the internal ALB admits the console's security group and not the whole VPC"
  }

  assert {
    condition     = aws_vpc_security_group_ingress_rule.api_il_from_internal_alb.from_port == 3000 && aws_vpc_security_group_ingress_rule.api_il_from_internal_alb.to_port == 3000
    error_message = "T-0069: the IL API tasks admit the internal ALB on the container port"
  }
}

# T-1172: ses_enabled without ses_region would create the identity in the stack region while SES_REGION stays unset. The precondition
# on terraform_data.ses_region_required refuses it in both roots, whether the region is unset or empty.
run "staging_refuses_ses_enabled_without_ses_region" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    ses_enabled = true
  }

  expect_failures = [terraform_data.ses_region_required]
}

run "staging_refuses_ses_enabled_with_an_empty_ses_region" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    ses_enabled = true
    ses_region  = ""
  }

  expect_failures = [terraform_data.ses_region_required]
}

run "staging_ses_enabled_with_ses_region_passes_the_same_region_to_the_adapter" {
  command = plan

  module {
    source = "./envs/staging"
  }

  variables {
    ses_enabled           = true
    ses_region            = "us-east-1"
    provider_notify_email = "ses"
    ses_from              = "club@staging.kesher.example"
    ses_templates         = "{}"
  }

  assert {
    condition     = length(module.ses) == 1 && module.api["il"].environment["SES_REGION"] == "us-east-1" && module.worker["us"].environment["SES_REGION"] == "us-east-1"
    error_message = "T-1172: the identity is built and the api and worker are told the region it lives in"
  }
}

run "prod_refuses_ses_enabled_without_ses_region" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    ses_enabled = true
  }

  expect_failures = [terraform_data.ses_region_required]
}

run "prod_refuses_ses_enabled_with_an_empty_ses_region" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    ses_enabled = true
    ses_region  = ""
  }

  expect_failures = [terraform_data.ses_region_required]
}

run "prod_ses_enabled_with_ses_region_passes_the_same_region_to_the_adapter" {
  command = plan

  module {
    source = "./envs/prod"
  }

  variables {
    ses_enabled           = true
    ses_region            = "us-east-1"
    provider_notify_email = "ses"
    ses_from              = "club@kesher.example"
    ses_templates         = "{}"
  }

  assert {
    condition     = length(module.ses) == 1 && module.api["il"].environment["SES_REGION"] == "us-east-1" && module.worker["us"].environment["SES_REGION"] == "us-east-1"
    error_message = "T-1172: the identity is built and the api and worker are told the region it lives in"
  }
}

# Plan-mode checks for modules/mail-records (T-0057): SPF, DMARC, DKIM, return path and CAA; and the Amazon SES records (T-1153).

mock_provider "aws" {}

variables {
  zone_id              = "Z00000000000000000000"
  domain               = "kesher.club"
  dmarc_report_address = "dmarc@kesher.club"
}

run "defaults_start_dmarc_at_none" {
  command = plan

  module {
    source = "./modules/mail-records"
  }

  assert {
    condition     = one(aws_route53_record.spf.records) == "v=spf1 include:spf.mtasv.net ~all"
    error_message = "SPF includes Postmark and soft-fails everything else"
  }

  assert {
    condition     = startswith(one(aws_route53_record.dmarc.records), "v=DMARC1; p=none; rua=mailto:dmarc@kesher.club;") && aws_route53_record.dmarc.name == "_dmarc.kesher.club"
    error_message = "DMARC starts at p=none with an aggregate report address"
  }

  assert {
    condition     = !strcontains(one(aws_route53_record.dmarc.records), "aspf") && !strcontains(one(aws_route53_record.dmarc.records), "adkim")
    error_message = "alignment stays relaxed: the return path is a subdomain"
  }

  assert {
    condition     = aws_route53_record.spf.name == "kesher.club" && aws_route53_record.caa.name == "kesher.club"
    error_message = "SPF and CAA sit at the apex"
  }

  assert {
    condition     = length(aws_route53_record.dkim) == 0
    error_message = "DKIM is written only when the Postmark selector and key are supplied"
  }

  assert {
    condition     = one(aws_route53_record.return_path).name == "pm-bounces.kesher.club" && one(one(aws_route53_record.return_path).records) == "pm.mtasv.net"
    error_message = "the Postmark return path is a CNAME"
  }

  assert {
    condition     = length(aws_route53_record.ses_dkim) == 0 && length(aws_route53_record.ses_mail_from_mx) == 0 && length(aws_route53_record.ses_mail_from_spf) == 0
    error_message = "no SES identity, no SES record"
  }

  assert {
    condition     = toset(aws_route53_record.caa.records) == toset(["0 issue \"amazon.com\"", "0 issue \"amazontrust.com\"", "0 issuewild \"amazon.com\"", "0 issuewild \"amazontrust.com\""])
    error_message = "CAA allows only Amazon's certificate authorities"
  }
}

run "dkim_and_stricter_policy" {
  command = plan

  module {
    source = "./modules/mail-records"
  }

  variables {
    dkim               = { selector = "20260101pm", value = "k=rsa;p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQ" }
    dmarc_policy       = "quarantine"
    caa_report_address = "security@kesher.club"
  }

  assert {
    condition     = one(aws_route53_record.dkim).name == "20260101pm._domainkey.kesher.club"
    error_message = "the DKIM record sits under the selector"
  }

  assert {
    condition     = strcontains(one(aws_route53_record.dmarc.records), "p=quarantine")
    error_message = "the policy follows the variable"
  }

  assert {
    condition     = contains(aws_route53_record.caa.records, "0 iodef \"mailto:security@kesher.club\"")
    error_message = "CAA violations are reported when an address is given"
  }
}

run "a_long_dkim_key_is_split_into_quoted_strings_and_a_null_return_path_is_skipped" {
  command = plan

  module {
    source = "./modules/mail-records"
  }

  variables {
    dkim               = { selector = "sel", value = "k=rsa;p=${join("", [for i in range(400) : "A"])}" }
    return_path_target = null
  }

  assert {
    condition     = length(regexall("\" \"", one(one(aws_route53_record.dkim).records))) == 1 && startswith(one(one(aws_route53_record.dkim).records), "\"k=rsa;p=") && endswith(one(one(aws_route53_record.dkim).records), "\"")
    error_message = "a 408 character key becomes two quoted strings of at most 255 characters"
  }

  assert {
    condition     = length(aws_route53_record.return_path) == 0
    error_message = "a null return path target writes no CNAME"
  }
}

run "refuses_a_bad_policy_and_a_bad_report_address" {
  command = plan

  module {
    source = "./modules/mail-records"
  }

  variables {
    dmarc_policy         = "off"
    dmarc_report_address = "not-an-address"
  }

  expect_failures = [var.dmarc_policy, var.dmarc_report_address]
}

run "an_ses_identity_publishes_three_dkim_cnames_and_a_mail_from_subdomain_and_leaves_the_apex_spf_alone" {
  command = plan

  module {
    source = "./modules/mail-records"
  }

  variables {
    ses_identities = {
      staging = {
        domain           = "staging.kesher.club"
        region           = "il-central-1"
        mail_from_domain = "mail.staging.kesher.club"
        dkim_tokens      = ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "cccccccccccccccccccccccccccccccc"]
      }
    }
  }

  assert {
    condition     = length(aws_route53_record.ses_dkim) == 3 && aws_route53_record.ses_dkim["staging-1"].type == "CNAME" && aws_route53_record.ses_dkim["staging-1"].name == "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb._domainkey.staging.kesher.club" && one(aws_route53_record.ses_dkim["staging-1"].records) == "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.dkim.amazonses.com"
    error_message = "Easy DKIM is three CNAMEs from <token>._domainkey.<domain> to <token>.dkim.amazonses.com"
  }

  assert {
    condition     = aws_route53_record.ses_mail_from_mx["staging"].name == "mail.staging.kesher.club" && one(aws_route53_record.ses_mail_from_mx["staging"].records) == "10 feedback-smtp.il-central-1.amazonses.com"
    error_message = "the MAIL FROM subdomain has an MX to the SES feedback endpoint of the identity's region"
  }

  assert {
    condition     = aws_route53_record.ses_mail_from_spf["staging"].name == "mail.staging.kesher.club" && one(aws_route53_record.ses_mail_from_spf["staging"].records) == "v=spf1 include:amazonses.com ~all"
    error_message = "SES SPF is on the MAIL FROM subdomain"
  }

  assert {
    condition     = one(aws_route53_record.spf.records) == "v=spf1 include:spf.mtasv.net ~all" && one(aws_route53_record.return_path).name == "pm-bounces.kesher.club"
    error_message = "the apex SPF and the Postmark return path are unchanged while Postmark is selectable"
  }
}

run "refuses_an_identity_without_three_dkim_tokens" {
  command = plan

  module {
    source = "./modules/mail-records"
  }

  variables {
    ses_identities = {
      staging = { domain = "staging.kesher.club", region = "il-central-1", mail_from_domain = "mail.staging.kesher.club", dkim_tokens = ["aaaa", "bbbb"] }
    }
  }

  expect_failures = [var.ses_identities]
}

run "refuses_a_mail_from_domain_outside_the_identity" {
  command = plan

  module {
    source = "./modules/mail-records"
  }

  variables {
    ses_identities = {
      staging = { domain = "staging.kesher.club", region = "il-central-1", mail_from_domain = "mail.kesher.club", dkim_tokens = ["aaaa", "bbbb", "cccc"] }
    }
  }

  expect_failures = [var.ses_identities]
}

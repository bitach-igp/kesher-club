# Plan-mode checks for modules/mail-records (T-0057): SPF, DMARC, DKIM, return path and CAA; and the Amazon SES records (T-1153).

mock_provider "aws" {}

variables {
  zone_id              = "Z00000000000000000000"
  domain               = "zuzime.com"
  dmarc_report_address = "dmarc@zuzime.com"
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
    condition     = startswith(one(aws_route53_record.dmarc.records), "v=DMARC1; p=none; rua=mailto:dmarc@zuzime.com;") && aws_route53_record.dmarc.name == "_dmarc.zuzime.com"
    error_message = "DMARC starts at p=none with an aggregate report address"
  }

  assert {
    condition     = !strcontains(one(aws_route53_record.dmarc.records), "aspf") && !strcontains(one(aws_route53_record.dmarc.records), "adkim")
    error_message = "alignment stays relaxed: the return path is a subdomain"
  }

  assert {
    condition     = aws_route53_record.spf.name == "zuzime.com" && aws_route53_record.caa.name == "zuzime.com"
    error_message = "SPF and CAA sit at the apex"
  }

  assert {
    condition     = length(aws_route53_record.dkim) == 0
    error_message = "DKIM is written only when the Postmark selector and key are supplied"
  }

  assert {
    condition     = one(aws_route53_record.return_path).name == "pm-bounces.zuzime.com" && one(one(aws_route53_record.return_path).records) == "pm.mtasv.net"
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
    caa_report_address = "security@zuzime.com"
  }

  assert {
    condition     = one(aws_route53_record.dkim).name == "20260101pm._domainkey.zuzime.com"
    error_message = "the DKIM record sits under the selector"
  }

  assert {
    condition     = strcontains(one(aws_route53_record.dmarc.records), "p=quarantine")
    error_message = "the policy follows the variable"
  }

  assert {
    condition     = contains(aws_route53_record.caa.records, "0 iodef \"mailto:security@zuzime.com\"")
    error_message = "CAA violations are reported when an address is given"
  }
}

run "a_long_postmark_dkim_key_is_two_strings_joined_by_inner_quotes_and_a_null_return_path_is_skipped" {
  command = plan

  module {
    source = "./modules/mail-records"
  }

  variables {
    dkim               = { selector = "sel", value = "k=rsa;p=${join("", [for i in range(400) : "A"])}" }
    return_path_target = null
  }

  # The AWS provider adds the outer quotes itself, so the value carries only the inner pair: first 255 characters, "", the other 153.
  assert {
    condition     = one(one(aws_route53_record.dkim).records) == "${substr("k=rsa;p=${join("", [for i in range(400) : "A"])}", 0, 255)}\"\"${substr("k=rsa;p=${join("", [for i in range(400) : "A"])}", 255, 153)}"
    error_message = "a 408 character key is exactly two chunks (255 and 153) joined by an inner pair of quotes"
  }

  assert {
    condition     = !startswith(one(one(aws_route53_record.dkim).records), "\"") && !endswith(one(one(aws_route53_record.dkim).records), "\"")
    error_message = "no outer quotes: the provider adds them, and a doubled pair is refused by Route 53 (InvalidCharacterString)"
  }

  assert {
    condition     = replace(one(one(aws_route53_record.dkim).records), "\"\"", "") == "k=rsa;p=${join("", [for i in range(400) : "A"])}"
    error_message = "the chunks reassemble to the key"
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
        domain           = "staging.zuzime.com"
        region           = "il-central-1"
        mail_from_domain = "mail.staging.zuzime.com"
        dkim_tokens      = ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "cccccccccccccccccccccccccccccccc"]
      }
    }
  }

  assert {
    condition     = length(aws_route53_record.ses_dkim) == 3 && aws_route53_record.ses_dkim["staging-1"].type == "CNAME" && aws_route53_record.ses_dkim["staging-1"].name == "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb._domainkey.staging.zuzime.com" && one(aws_route53_record.ses_dkim["staging-1"].records) == "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.dkim.amazonses.com"
    error_message = "Easy DKIM is three CNAMEs from <token>._domainkey.<domain> to <token>.dkim.amazonses.com"
  }

  assert {
    condition     = aws_route53_record.ses_mail_from_mx["staging"].name == "mail.staging.zuzime.com" && one(aws_route53_record.ses_mail_from_mx["staging"].records) == "10 feedback-smtp.il-central-1.amazonses.com"
    error_message = "the MAIL FROM subdomain has an MX to the SES feedback endpoint of the identity's region"
  }

  assert {
    condition     = aws_route53_record.ses_mail_from_spf["staging"].name == "mail.staging.zuzime.com" && one(aws_route53_record.ses_mail_from_spf["staging"].records) == "v=spf1 include:amazonses.com ~all"
    error_message = "SES SPF is on the MAIL FROM subdomain"
  }

  assert {
    condition     = one(aws_route53_record.spf.records) == "v=spf1 include:spf.mtasv.net ~all" && one(aws_route53_record.return_path).name == "pm-bounces.zuzime.com"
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
      staging = { domain = "staging.zuzime.com", region = "il-central-1", mail_from_domain = "mail.staging.zuzime.com", dkim_tokens = ["aaaa", "bbbb"] }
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
      staging = { domain = "staging.zuzime.com", region = "il-central-1", mail_from_domain = "mail.zuzime.com", dkim_tokens = ["aaaa", "bbbb", "cccc"] }
    }
  }

  expect_failures = [var.ses_identities]
}

# T-1381: moving a domain that already has mail (zuzime.com from GoDaddy, Google Workspace). The zone must carry the MX, the apex
# TXT (SPF and the site verification in ONE record set: Route 53 allows one TXT RRset per name) and the extra DKIM selectors.

run "defaults_add_no_mx_no_verification_and_no_extra_dkim" {
  command = plan

  module {
    source = "./modules/mail-records"
  }

  assert {
    condition     = length(aws_route53_record.mx) == 0 && length(aws_route53_record.extra_dkim) == 0
    error_message = "without the new variables no MX and no extra DKIM record is planned"
  }

  assert {
    condition     = aws_route53_record.spf.records == toset(["v=spf1 include:spf.mtasv.net ~all"])
    error_message = "the apex TXT is exactly today's single SPF string"
  }
}

run "mx_records_render_at_the_apex" {
  command = plan

  module {
    source = "./modules/mail-records"
  }

  variables {
    mx_records = [{ priority = 1, host = "smtp.google.com." }, { priority = 5, host = "alt1.aspmx.l.google.com" }]
  }

  assert {
    condition     = one(aws_route53_record.mx).name == "zuzime.com" && one(aws_route53_record.mx).type == "MX"
    error_message = "the MX sits at the apex"
  }

  assert {
    condition     = toset(one(aws_route53_record.mx).records) == toset(["1 smtp.google.com.", "5 alt1.aspmx.l.google.com"])
    error_message = "each MX value is '<priority> <host>'"
  }
}

run "the_apex_txt_holds_spf_with_every_include_and_the_verification_in_one_record" {
  command = plan

  module {
    source = "./modules/mail-records"
  }

  variables {
    spf_includes           = ["_spf.google.com", "spf.mtasv.net"]
    apex_txt_verifications = ["google-site-verification=abc123"]
  }

  assert {
    condition     = aws_route53_record.spf.name == "zuzime.com" && aws_route53_record.spf.type == "TXT"
    error_message = "one apex TXT record"
  }

  assert {
    condition     = toset(aws_route53_record.spf.records) == toset(["v=spf1 include:_spf.google.com include:spf.mtasv.net ~all", "google-site-verification=abc123"])
    error_message = "the SPF string (every include) and the verification are two values of the same record set"
  }
}

run "a_long_extra_dkim_is_split_and_reassembles" {
  command = plan

  module {
    source = "./modules/mail-records"
  }

  variables {
    extra_dkim = {
      google = "v=DKIM1;k=rsa;p=${join("", [for i in range(500) : "B"])}"
      short  = "v=DKIM1;k=rsa;p=SHORT"
    }
  }

  assert {
    condition     = aws_route53_record.extra_dkim["google"].name == "google._domainkey.zuzime.com" && one(aws_route53_record.extra_dkim["google"].records) == "${substr("v=DKIM1;k=rsa;p=${join("", [for i in range(500) : "B"])}", 0, 255)}\"\"${substr("v=DKIM1;k=rsa;p=${join("", [for i in range(500) : "B"])}", 255, 255)}\"\"${substr("v=DKIM1;k=rsa;p=${join("", [for i in range(500) : "B"])}", 510, 10)}"
    error_message = "a 520 character key is three chunks (255, 255, 10) joined by an inner pair of quotes, under <selector>._domainkey"
  }

  assert {
    condition     = replace(one(aws_route53_record.extra_dkim["google"].records), "\"\"", "") == "v=DKIM1;k=rsa;p=${join("", [for i in range(500) : "B"])}" && length(regexall("\"\"", one(aws_route53_record.extra_dkim["google"].records))) == 2
    error_message = "the chunks reassemble to the input"
  }

  assert {
    condition     = one(aws_route53_record.extra_dkim["short"].records) == "v=DKIM1;k=rsa;p=SHORT"
    error_message = "a value of 255 characters or fewer is written plain, with no quotes at all"
  }

  assert {
    condition     = alltrue([for r in values(aws_route53_record.extra_dkim) : !startswith(one(r.records), "\"") && !endswith(one(r.records), "\"")])
    error_message = "no extra DKIM value starts or ends with a quote: the provider adds the outer pair"
  }
}

run "refuses_empty_or_malformed_values" {
  command = plan

  module {
    source = "./modules/mail-records"
  }

  variables {
    mx_records             = [{ priority = 1, host = "" }]
    apex_txt_verifications = [""]
    extra_dkim             = { google = "" }
  }

  expect_failures = [var.mx_records, var.apex_txt_verifications, var.extra_dkim]
}

run "refuses_an_mx_host_that_is_not_a_fqdn" {
  command = plan

  module {
    source = "./modules/mail-records"
  }

  variables {
    mx_records = [{ priority = 1, host = "localhost" }]
  }

  expect_failures = [var.mx_records]
}

run "two_selectors_may_share_one_key_and_one_may_equal_the_postmark_key" {
  command = plan

  module {
    source = "./modules/mail-records"
  }

  variables {
    dkim       = { selector = "pm1", value = "k=rsa;p=SAME" }
    extra_dkim = { a = "k=rsa;p=SAME", b = "k=rsa;p=SAME" }
  }

  assert {
    condition     = one(aws_route53_record.extra_dkim["a"].records) == "k=rsa;p=SAME" && one(aws_route53_record.extra_dkim["b"].records) == "k=rsa;p=SAME" && one(one(aws_route53_record.dkim).records) == "k=rsa;p=SAME"
    error_message = "identical keys under different selectors each get their own record"
  }
}

run "refuses_a_selector_that_is_not_a_dns_label" {
  command = plan

  module {
    source = "./modules/mail-records"
  }

  variables {
    extra_dkim = { "a.b" = "k=rsa;p=X", "bad sel" = "k=rsa;p=X" }
  }

  expect_failures = [var.extra_dkim]
}

run "refuses_an_extra_selector_equal_to_the_postmark_selector" {
  command = plan

  module {
    source = "./modules/mail-records"
  }

  variables {
    dkim       = { selector = "pm1", value = "k=rsa;p=X" }
    extra_dkim = { pm1 = "k=rsa;p=Y" }
  }

  expect_failures = [aws_route53_record.extra_dkim]
}

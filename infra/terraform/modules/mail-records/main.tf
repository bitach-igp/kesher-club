# Mail authentication and certificate-issuance records for the public zone (T-0057). Without SPF, DKIM and DMARC the OTP and
# receipt e-mail (Postmark, Amazon SES) lands in spam; CAA limits who can issue a certificate for the domain.
# Postmark's records (apex SPF, one DKIM TXT, the pm-bounces return path) stay while Postmark is selectable. SES (T-1153) adds its
# own: three Easy DKIM CNAMEs and a custom MAIL FROM subdomain with an MX and its own SPF, per identity in `ses_identities`. SES
# is not added to the apex SPF: its SPF lives on the MAIL FROM subdomain.
# T-1381: a domain moved in with mail already hosted elsewhere (Google Workspace) adds an apex MX, site verifications in the apex TXT
# record set beside the SPF string, and more DKIM selectors; all empty by default.

locals {
  spf = "v=spf1 ${join(" ", [for h in var.spf_includes : "include:${h}"])} ~all"
  rua = "mailto:${var.dmarc_report_address}"
  # Route 53 takes a TXT value as quoted strings of at most 255 characters each; a 2048-bit DKIM key is longer than one. The AWS
  # provider wraps every `records` value in quotes itself, so a long value is written as chunk\"\"chunk (inner \"\" only, no outer
  # quotes): the provider's quotes make "chunk""chunk", two strings. A value of 255 characters or fewer stays plain (T-1382).
  dkim_value = var.dkim == null ? null : local.dkim_quoted[""]
  # The same form for the other senders' keys (T-1381), keyed by selector so two selectors may share a key (or one equal Postmark's).
  # The "" entry is Postmark's: no selector is empty.
  dkim_quoted = merge(
    { for k, v in var.extra_dkim : k => join("\"\"", regexall(".{1,255}", v)) },
    var.dkim == null ? {} : { "" = join("\"\"", regexall(".{1,255}", var.dkim.value)) },
  )

  # One apex TXT record set: the SPF string and any site verifications (T-1381). Route 53 allows one TXT RRset per name.
  apex_txt = concat([local.spf], var.apex_txt_verifications)

  # Easy DKIM: each identity publishes three CNAMEs, <token>._domainkey.<domain> -> <token>.dkim.amazonses.com.
  ses_dkim_records = flatten([
    for k, id in var.ses_identities : [
      for i, token in id.dkim_tokens : {
        key   = "${k}-${i}"
        name  = "${token}._domainkey.${id.domain}"
        value = "${token}.dkim.amazonses.com"
      }
    ]
  ])
  # SPF for SES sits on the MAIL FROM subdomain, where SES sets the envelope sender; the apex SPF is untouched.
  ses_mail_from_spf = "v=spf1 include:amazonses.com ~all"
}

resource "aws_route53_record" "spf" {
  zone_id = var.zone_id
  name    = var.domain
  type    = "TXT"
  ttl     = 300
  records = local.apex_txt
}

resource "aws_route53_record" "mx" {
  count = length(var.mx_records) == 0 ? 0 : 1

  zone_id = var.zone_id
  name    = var.domain
  type    = "MX"
  ttl     = 300
  records = [for m in var.mx_records : "${m.priority} ${m.host}"]
}

resource "aws_route53_record" "extra_dkim" {
  for_each = var.extra_dkim

  zone_id = var.zone_id
  name    = "${each.key}._domainkey.${var.domain}"
  type    = "TXT"
  ttl     = 300
  records = [local.dkim_quoted[each.key]]

  lifecycle {
    precondition {
      condition     = var.dkim == null ? true : each.key != var.dkim.selector
      error_message = "An extra DKIM selector must differ from the Postmark selector: both would write the same record name."
    }
  }
}

resource "aws_route53_record" "dmarc" {
  zone_id = var.zone_id
  name    = "_dmarc.${var.domain}"
  type    = "TXT"
  ttl     = 300
  # Relaxed alignment (the default): Postmark's return path is pm-bounces.<domain> and the SES MAIL FROM is mail.<identity domain>,
  # both subdomains, so strict SPF alignment would fail and DMARC would pass on DKIM alone.
  records = ["v=DMARC1; p=${var.dmarc_policy}; rua=${local.rua}; fo=1"]
}

resource "aws_route53_record" "dkim" {
  count = var.dkim == null ? 0 : 1

  zone_id = var.zone_id
  name    = "${var.dkim.selector}._domainkey.${var.domain}"
  type    = "TXT"
  ttl     = 300
  records = [local.dkim_value]
}

resource "aws_route53_record" "return_path" {
  count = var.return_path_target == null ? 0 : 1

  zone_id = var.zone_id
  name    = "pm-bounces.${var.domain}"
  type    = "CNAME"
  ttl     = 300
  records = [var.return_path_target]
}

resource "aws_route53_record" "ses_dkim" {
  for_each = { for r in local.ses_dkim_records : r.key => r }

  zone_id = var.zone_id
  name    = each.value.name
  type    = "CNAME"
  ttl     = 300
  records = [each.value.value]
}

resource "aws_route53_record" "ses_mail_from_mx" {
  for_each = var.ses_identities

  zone_id = var.zone_id
  name    = each.value.mail_from_domain
  type    = "MX"
  ttl     = 300
  records = ["10 feedback-smtp.${each.value.region}.amazonses.com"]
}

resource "aws_route53_record" "ses_mail_from_spf" {
  for_each = var.ses_identities

  zone_id = var.zone_id
  name    = each.value.mail_from_domain
  type    = "TXT"
  ttl     = 300
  records = [local.ses_mail_from_spf]
}

resource "aws_route53_record" "caa" {
  zone_id = var.zone_id
  name    = var.domain
  type    = "CAA"
  ttl     = 300
  records = concat(
    [for ca in var.caa_issuers : "0 issue \"${ca}\""],
    [for ca in var.caa_issuers : "0 issuewild \"${ca}\""],
    var.caa_report_address == null ? [] : ["0 iodef \"mailto:${var.caa_report_address}\""],
  )
}

# T-1383: an interim "Coming soon" page for the apex and www of var.root_domain, until the real site (envs/prod module.web) takes the
# apex. Everything is behind var.interim_site_enabled (default false: the live plan is unchanged). One private bucket, one CloudFront
# distribution with Origin Access Control, one ACM certificate (us-east-1, validated by records in the zone) and alias A and AAAA
# records. modules/cloudfront-waf is not reused: it needs a KMS key, a WAF web ACL and an aws.edge provider that this root does not
# have, and a page with no input needs none of them. envs/prod's web_apex takes the same names: turn this OFF first (domain.md).

locals {
  interim_hosts  = var.interim_site_enabled ? { apex = var.root_domain, www = "www.${var.root_domain}" } : {}
  interim_bucket = "zuz-interim-site-${var.shared_account_id}"
  # One alias A and AAAA per host (the distribution is dual-stack).
  interim_records = { for p in setproduct(keys(local.interim_hosts), ["A", "AAAA"]) : "${p[0]}-${p[1]}" => { host = local.interim_hosts[p[0]], type = p[1] } }
}

# ---- origin bucket -----------------------------------------------------------------------------

resource "aws_s3_bucket" "interim" {
  count  = var.interim_site_enabled ? 1 : 0
  bucket = local.interim_bucket
  tags   = { Name = local.interim_bucket }

  # Only the one public page lives here; turning the page off must not stop on old versions.
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "interim" {
  count                   = var.interim_site_enabled ? 1 : 0
  bucket                  = aws_s3_bucket.interim[0].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "interim" {
  count  = var.interim_site_enabled ? 1 : 0
  bucket = aws_s3_bucket.interim[0].id
  versioning_configuration {
    status = "Enabled"
  }
}

# SSE-S3, not a CMK: the content is one public page, and a key policy for CloudFront would be a second thing to remove before prod.
#tfsec:ignore:aws-s3-encryption-customer-key
resource "aws_s3_bucket_server_side_encryption_configuration" "interim" {
  count  = var.interim_site_enabled ? 1 : 0
  bucket = aws_s3_bucket.interim[0].id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_logging" "interim" {
  count         = var.interim_site_enabled ? 1 : 0
  bucket        = aws_s3_bucket.interim[0].id
  target_bucket = module.logs_bucket.bucket_name
  target_prefix = "s3/${local.interim_bucket}/"
}

resource "aws_s3_bucket_lifecycle_configuration" "interim" {
  count  = var.interim_site_enabled ? 1 : 0
  bucket = aws_s3_bucket.interim[0].id
  rule {
    id     = "expire-old-versions"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = 30
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

data "aws_iam_policy_document" "interim_bucket" {
  count = var.interim_site_enabled ? 1 : 0

  statement {
    sid       = "CloudFrontRead"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.interim[0].arn}/*"]
    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.interim[0].arn]
    }
  }

  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.interim[0].arn, "${aws_s3_bucket.interim[0].arn}/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "interim" {
  count  = var.interim_site_enabled ? 1 : 0
  bucket = aws_s3_bucket.interim[0].id
  policy = data.aws_iam_policy_document.interim_bucket[0].json

  # The account-wide block (aws_s3_account_public_access_block) and this bucket's own are set before a policy is attached.
  depends_on = [aws_s3_bucket_public_access_block.interim]
}

# The page. The hash makes a changed file a new version; the short cache keeps the switch to the real site quick.
resource "aws_s3_object" "interim_index" {
  count = var.interim_site_enabled ? 1 : 0

  bucket        = aws_s3_bucket.interim[0].id
  key           = "index.html"
  source        = "${path.module}/interim-site/index.html"
  source_hash   = filemd5("${path.module}/interim-site/index.html")
  content_type  = "text/html; charset=utf-8"
  cache_control = "public, max-age=300"
}

# ---- certificate (us-east-1: CloudFront takes no other region) -----------------------------------

resource "aws_acm_certificate" "interim" {
  count = var.interim_site_enabled ? 1 : 0

  domain_name               = var.root_domain
  subject_alternative_names = ["www.${var.root_domain}"]
  validation_method         = "DNS"

  lifecycle {
    create_before_destroy = true

    precondition {
      condition     = var.region == "us-east-1"
      error_message = "interim_site_enabled needs region = us-east-1: CloudFront takes ACM certificates only from us-east-1, and this root has no second provider for it."
    }
  }
}

# Keyed by the two static host names (apex, www), so the keys are known at plan time; ACM's options, known only after the certificate
# exists, fill the values.
resource "aws_route53_record" "interim_validation" {
  for_each = local.interim_hosts

  zone_id         = aws_route53_zone.root.zone_id
  name            = one([for o in aws_acm_certificate.interim[0].domain_validation_options : o.resource_record_name if o.domain_name == each.value])
  type            = one([for o in aws_acm_certificate.interim[0].domain_validation_options : o.resource_record_type if o.domain_name == each.value])
  ttl             = 60
  records         = [one([for o in aws_acm_certificate.interim[0].domain_validation_options : o.resource_record_value if o.domain_name == each.value])]
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "interim" {
  count = var.interim_site_enabled ? 1 : 0

  certificate_arn         = aws_acm_certificate.interim[0].arn
  validation_record_fqdns = [for r in aws_route53_record.interim_validation : r.fqdn]
}

# ---- CloudFront --------------------------------------------------------------------------------

resource "aws_cloudfront_origin_access_control" "interim" {
  count = var.interim_site_enabled ? 1 : 0

  name                              = "zuz-interim-site"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

resource "aws_cloudfront_response_headers_policy" "interim" {
  count = var.interim_site_enabled ? 1 : 0

  name = "zuz-interim-site-security-headers"

  security_headers_config {
    strict_transport_security {
      access_control_max_age_sec = 31536000
      include_subdomains         = false
      preload                    = false
      override                   = true
    }
    content_type_options {
      override = true
    }
    frame_options {
      frame_option = "DENY"
      override     = true
    }
    referrer_policy {
      referrer_policy = "no-referrer"
      override        = true
    }
    content_security_policy {
      # The page has one inline style block and no script, image, font or request.
      content_security_policy = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
      override                = true
    }
  }
}

# No WAF: a static page with no input and no API behind it; the web ACL (and the second provider it needs) comes with the real site.
#tfsec:ignore:aws-cloudfront-enable-waf
resource "aws_cloudfront_distribution" "interim" {
  count = var.interim_site_enabled ? 1 : 0

  enabled             = true
  comment             = "zuz-interim-site (T-1383)"
  aliases             = values(local.interim_hosts)
  default_root_object = "index.html"
  http_version        = "http2and3"
  is_ipv6_enabled     = true
  price_class         = "PriceClass_100"

  origin {
    domain_name              = aws_s3_bucket.interim[0].bucket_regional_domain_name
    origin_id                = "s3-${local.interim_bucket}"
    origin_access_control_id = aws_cloudfront_origin_access_control.interim[0].id
  }

  default_cache_behavior {
    target_origin_id           = "s3-${local.interim_bucket}"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    cache_policy_id            = "658327ea-f89d-4fab-a63d-7e88639e58f6" # AWS managed CachingOptimized
    response_headers_policy_id = aws_cloudfront_response_headers_policy.interim[0].id
  }

  # A path that is not the page: the page itself, with the honest status (a private bucket answers a missing key with 403).
  custom_error_response {
    error_code            = 403
    response_code         = 404
    response_page_path    = "/index.html"
    error_caching_min_ttl = 60
  }
  custom_error_response {
    error_code            = 404
    response_code         = 404
    response_page_path    = "/index.html"
    error_caching_min_ttl = 60
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.interim[0].certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }

  logging_config {
    bucket          = module.logs_bucket.bucket_domain_name
    prefix          = "cloudfront/zuz-interim-site/"
    include_cookies = false
  }
}

# ---- records -----------------------------------------------------------------------------------

# Written in the zone beside the SPF, MX and CAA records. envs/prod's web_apex needs these names: turn the page off first.
resource "aws_route53_record" "interim_site" {
  for_each = local.interim_records

  zone_id = aws_route53_zone.root.zone_id
  name    = each.value.host
  type    = each.value.type
  alias {
    name                   = aws_cloudfront_distribution.interim[0].domain_name
    zone_id                = aws_cloudfront_distribution.interim[0].hosted_zone_id
    evaluate_target_health = false
  }
}

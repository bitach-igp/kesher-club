output "distribution_id" {
  value = aws_cloudfront_distribution.this.id
}

output "distribution_domain_name" {
  value = aws_cloudfront_distribution.this.domain_name
}

output "distribution_hosted_zone_id" {
  value = aws_cloudfront_distribution.this.hosted_zone_id
}

output "bucket_name" {
  value = aws_s3_bucket.site.bucket
}

output "distribution_arn" {
  value = aws_cloudfront_distribution.this.arn
}

# T-1178: the hostnames the distribution answers on (var.domain_names), so a root test can assert the apex is one of them.
output "aliases" {
  value = aws_cloudfront_distribution.this.aliases
}

# T-1307: where the parts landed, so a root test can tell the edge provider's work from the workload provider's.
output "web_acl_arn" {
  value = aws_wafv2_web_acl.this.arn
}

output "bucket_region" {
  value = aws_s3_bucket.site.region
}

# The certificate the distribution's viewer_certificate is given.
output "viewer_certificate_arn" {
  value = var.certificate_arn
}

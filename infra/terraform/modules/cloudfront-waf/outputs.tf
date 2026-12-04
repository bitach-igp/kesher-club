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

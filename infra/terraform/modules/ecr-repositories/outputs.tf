output "release_repository_arns" {
  description = "App to release repository ARN."
  value       = { for app, r in aws_ecr_repository.release : app => r.arn }
}

output "release_repository_urls" {
  description = "App to release repository URL."
  value       = { for app, r in aws_ecr_repository.release : app => r.repository_url }
}

output "release_repository_names" {
  description = "Release repository names, <release_prefix>/<app>."
  value       = sort(values(local.release_repository_names))
}

output "preview_repository_arns" {
  description = "App to preview repository ARN."
  value       = { for app, r in aws_ecr_repository.preview : app => r.arn }
}

output "preview_repository_urls" {
  description = "App to preview repository URL."
  value       = { for app, r in aws_ecr_repository.preview : app => r.repository_url }
}

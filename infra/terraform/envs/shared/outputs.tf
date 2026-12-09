output "member_account_ids" {
  description = "Account ids keyed by environment; feed these into envs/staging and envs/prod. prod is var.prod_account_id (T-1305), the existing account."
  value       = local.account_ids
}

output "deploy_role_arns" {
  description = "Deploy role ARNs the CI roles assume (created by each env root)."
  value       = local.deploy_role_arns
}

output "ci_role_arn" {
  description = "The non-prod CI role (deploy.yml's verify job on main, pull-request previews, deploy-web.yml on staging; pushes zuz-preview/* only, T-0086). Set this as the AWS_CI_ROLE_ARN repository variable in GitHub."
  value       = module.oidc.role_arn

  # module.ecr names this role as the only preview pusher by a composed ARN (T-0086); fail the plan if the role created differs.
  precondition {
    condition     = module.oidc.role_arn == local.ci_role_arn
    error_message = "module.oidc's non-prod role differs from the ARN module.ecr admits as the preview pusher (local.ci_role_arn)."
  }
}

output "release_role_arn" {
  description = "The release role (T-0086), assumable only by release.yml on main: the only role that may push a release image. Set this as the AWS_RELEASE_ROLE_ARN repository variable."
  value       = module.oidc.release_role_arn

  # module.ecr names this role as the only release pusher by a composed ARN; fail the plan if the role created differs. A precondition,
  # not a check block, which tfsec cannot parse.
  precondition {
    condition     = module.oidc.release_role_arn == local.release_role_arn
    error_message = "module.oidc's release role differs from the ARN module.ecr admits as the release pusher (local.release_role_arn)."
  }
}

output "ci_prod_role_arn" {
  description = "The prod CI role, assumed only by the prod pipeline's deploy build (T-0078; envs/prod-pipeline passes it as PROD_CI_ROLE_ARN). No longer a GitHub repository variable: AWS_CI_ROLE_PROD_ARN goes away."
  value       = module.oidc.prod_role_arn
}

output "prod_handoff_role_arn" {
  description = "The handoff role (T-0078), assumable only by release.yml on main; may only assume the prod pipeline's starter role. Set this as the AWS_PROD_HANDOFF_ROLE_ARN repository variable (T-0079)."
  value       = module.oidc.handoff_role_arn
}

output "plan_role_arn" {
  description = "The read-only plan role (T-0094), assumable only by a pull_request job. Set this as the TF_PLAN_ROLE_ARN repository variable."
  value       = module.oidc.plan_role_arn
}

output "staging_deploy_role_arn" {
  description = "The staging-deploy role (T-0076), assumable only by deploy.yml on environment:staging from main. Set this as the AWS_STAGING_DEPLOY_ROLE_ARN repository variable (deploy.yml uses it from T-0090)."
  value       = module.oidc.staging_deploy_role_arn
}

output "ecr_repository_urls" {
  description = "The release repositories, zuz/<app>, by app."
  value       = module.ecr.release_repository_urls
}

output "preview_ecr_repository_urls" {
  description = "The pull-request preview repositories, zuz-preview/<app>, by app (T-0086)."
  value       = module.ecr.preview_repository_urls
}

output "ecr_registry" {
  value = "${var.shared_account_id}.dkr.ecr.${var.region}.amazonaws.com"
}

# T-1319: what staging and prod's ecr_registry is set to (their root fails the plan if its region is not their own). The source
# registry above stays where release.yml pushes and scans.
output "ecr_replica_registry" {
  description = "The release repositories' replica registry: <club-shared account>.dkr.ecr.<ecr_replica_region>.<dns suffix>. Set staging's and prod's ecr_registry to it."
  value       = "${var.shared_account_id}.dkr.ecr.${var.ecr_replica_region}.${data.aws_partition.current.dns_suffix}"
}

output "hosted_zone_id" {
  value = aws_route53_zone.root.zone_id
}

output "hosted_zone_name_servers" {
  description = "Delegate the domain to these at the registrar."
  value       = aws_route53_zone.root.name_servers
}

output "locked_backup_vault_arn" {
  description = "ARN of zuz-locked, in var.locked_vault_region (eu-central-1 by default)."
  value       = aws_backup_vault.locked.arn
}

output "organization_id" {
  value = aws_organizations_organization.this.id
}

# T-1383: read this before the first envs/prod apply (docs/setup/release.md): it must print false once the interim page is turned off.
output "interim_site_enabled" {
  description = "Whether the interim Coming soon page owns the apex and www records. Must be false before envs/prod creates web_apex."
  value       = var.interim_site_enabled
}

output "interim_site_distribution_domain_name" {
  description = "The interim page's CloudFront domain name, or null while it is off."
  value       = var.interim_site_enabled ? aws_cloudfront_distribution.interim[0].domain_name : null
}

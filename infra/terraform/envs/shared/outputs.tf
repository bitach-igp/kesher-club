output "member_account_ids" {
  description = "Account ids keyed by environment; feed these into envs/staging and envs/prod."
  value       = { for k, a in aws_organizations_account.member : k => a.id }
}

output "deploy_role_arns" {
  description = "Deploy role ARNs the CI roles assume (created by each env root)."
  value       = local.deploy_role_arns
}

output "ci_role_arn" {
  description = "The non-prod CI role (main, pull requests, deploy-web.yml on staging). Set this as the AWS_CI_ROLE_ARN repository variable in GitHub."
  value       = module.oidc.role_arn
}

output "ci_prod_role_arn" {
  description = "The prod CI role, assumable only from the prod GitHub environment. Set this as the AWS_CI_ROLE_PROD_ARN repository variable (T-0070)."
  value       = module.oidc.prod_role_arn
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
  value = { for k, r in aws_ecr_repository.this : k => r.repository_url }
}

output "ecr_registry" {
  value = "${var.shared_account_id}.dkr.ecr.${var.region}.amazonaws.com"
}

output "hosted_zone_id" {
  value = aws_route53_zone.root.zone_id
}

output "hosted_zone_name_servers" {
  description = "Delegate the domain to these at the registrar."
  value       = aws_route53_zone.root.name_servers
}

output "locked_backup_vault_arn" {
  value = aws_backup_vault.locked.arn
}

output "organization_id" {
  value = aws_organizations_organization.this.id
}

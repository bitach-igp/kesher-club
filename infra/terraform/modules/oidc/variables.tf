variable "github_repository" {
  description = "owner/repo that may assume the CI roles."
  type        = string
}

variable "role_name" {
  description = "The non-prod CI role: the workflows in ci_workflow_subjects on main, staging and pull requests. It can never reach a prod role."
  type        = string
  default     = "zuz-github-ci"
}

variable "prod_role_name" {
  description = "The prod CI role: it trusts no GitHub OIDC subject and no other principal (an Allow for the account root alone, overridden by a Deny of every principal, fixed in the module; T-0074), whatever the repository's subject template; T-0078 re-trusts it to the AWS prod pipeline's deploy build."
  type        = string
  default     = "zuz-github-ci-prod"
}

variable "ci_workflow_subjects" {
  description = <<-EOT
    Who may assume the non-prod role (T-0074): each entry names a workflow file in .github/workflows and the context it runs in,
    `ref:refs/heads/main` (a job without an environment, on main), `environment:<name>` (a job on that GitHub environment, run from main)
    or `pull_request` (a pull request job without an environment). The module renders each in the customised subject shape, which is
    INFERRED for push, pull_request and workflow_dispatch jobs (GitHub documents only the environment example): docs/setup/release.md
    verifies it against real tokens before any apply. Never prod.
  EOT
  type = list(object({
    workflow = string
    context  = string
  }))
  default = [
    { workflow = "release.yml", context = "ref:refs/heads/main" },
    { workflow = "deploy.yml", context = "ref:refs/heads/main" }, # the verify job (no environment)
    { workflow = "deploy.yml", context = "environment:staging" },
    { workflow = "deploy-web.yml", context = "environment:staging" },
    { workflow = "preview.yml", context = "pull_request" },
  ]

  validation {
    condition = length(var.ci_workflow_subjects) > 0 && alltrue([
      for s in var.ci_workflow_subjects :
      can(regex("^[A-Za-z0-9_-][A-Za-z0-9._-]*\\.ya?ml$", s.workflow)) &&
      can(regex("^(ref:refs/heads/main|pull_request|environment:[A-Za-z0-9_-]+)$", s.context)) &&
      !can(regex("(?i)prod", "${s.workflow} ${s.context}"))
    ])
    error_message = "ci_workflow_subjects: each workflow is one file name in .github/workflows (no path, no wildcard), each context is ref:refs/heads/main, pull_request or environment:<name>, and none names prod: prod is never reached through the non-prod role (T-0070, T-0074)."
  }
}

variable "thumbprints" {
  description = "GitHub OIDC root CA thumbprints. AWS no longer validates these for GitHub, but the API still requires at least one value."
  type        = list(string)
  default     = ["6938fd4d98bab03faadb97b34396831e3780aea1", "1c58a3a8518e8759bf075b76b750d4f2df264fcd"]
}

variable "ecr_repository_arns" {
  type = list(string)
}

variable "assumable_role_arns" {
  description = "Deploy role ARNs the NON-PROD CI role may assume: club-staging's only. Refused if it lists prod's deploy role."
  type        = list(string)

  validation {
    condition     = !contains(var.assumable_role_arns, var.prod_deploy_role_arn)
    error_message = "assumable_role_arns must not list prod's deploy role: the non-prod role (main, pull requests, staging) never reaches prod (T-0070)."
  }
}

variable "prod_deploy_role_arn" {
  description = "Prod's deploy role ARN: only the prod CI role may assume it (it also gets assumable_role_arns, staging's, for the prod gate)."
  type        = string
}

variable "staging_domain" {
  description = "Staging's domain in the shared hosted zone (a subdomain, e.g. staging.example.com). The non-prod role may change records only at this name and under it."
  type        = string

  validation {
    condition     = length(split(".", var.staging_domain)) >= 3 && !can(regex("[*?]", var.staging_domain)) && !can(regex("(?i)prod", var.staging_domain))
    error_message = "staging_domain must be a subdomain of the zone (at least three labels, so never the zone apex), with no wildcard and no prod name (T-0070)."
  }
}

variable "state_object_keys" {
  description = "Terraform state object keys the non-prod role may read and write (the staging root and the per-PR previews). Never prod's."
  type        = list(string)
  default     = ["envs/staging.tfstate", "preview/*"]

  validation {
    condition     = !anytrue([for k in var.state_object_keys : can(regex("(?i)prod", k))])
    error_message = "state_object_keys must not name prod's state: the prod role owns it (T-0070)."
  }
}

variable "prod_state_object_keys" {
  description = "Terraform state object keys the prod role may read and write."
  type        = list(string)
  default     = ["envs/prod.tfstate"]
}

variable "hosted_zone_arns" {
  description = "Route 53 hosted zone ARNs both CI roles may write records in (ACM validation, preview hostnames)."
  type        = list(string)
  default     = []
}

variable "state_bucket_arn" {
  type = string
}

variable "state_lock_table_arn" {
  type = string
}

variable "state_kms_key_arn" {
  type = string
}

variable "tags" {
  type    = map(string)
  default = {}
}

# ---- the plan role (T-0094) ------------------------------------------------------------------------------------------

variable "plan_role_name" {
  description = "The read-only plan role: assumable only by terraform-plan.yml on a pull request (subject fixed in the module, T-0074); reads staging's state and assumes staging's zuz-plan. Must differ from both CI roles."
  type        = string
  default     = "zuz-github-plan"
}

variable "plan_assumable_role_arn" {
  description = "Staging's zuz-plan role ARN (composed by envs/shared from the staging account id): the only role the plan role may assume."
  type        = string

  validation {
    condition     = can(regex("^arn:[a-z-]+:iam::[0-9]{12}:role/zuz-plan$", var.plan_assumable_role_arn)) && split(":", var.plan_assumable_role_arn)[4] != split(":", var.prod_deploy_role_arn)[4]
    error_message = "plan_assumable_role_arn must be a zuz-plan role outside prod's account: a pull request plans staging only (T-0094)."
  }
}

variable "plan_state_object_key" {
  description = "The one Terraform state object the plan role may read: staging's."
  type        = string
  default     = "envs/staging.tfstate"

  validation {
    condition     = !can(regex("(?i)prod", var.plan_state_object_key)) && !can(regex("[*?]", var.plan_state_object_key))
    error_message = "plan_state_object_key must be one exact key and never prod's state (T-0094)."
  }
}

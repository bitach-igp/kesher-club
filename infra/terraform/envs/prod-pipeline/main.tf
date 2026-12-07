# The prod pipeline's root (T-0081): applied by the owner by hand, with administrator credentials in the prod account, never by the
# pipeline. Its state key (envs/prod-pipeline.tfstate) is not one the pipeline's roles may write (T-0078 keeps prod_state_object_keys
# to prod's own key), so a deploy can never change its own gate. T-0084 adds the pipeline's roles here, T-0085 the guard, T-0096 the
# pipeline itself.

locals {
  tags = {
    Project     = "zuz"
    Environment = "prod"
    Component   = "prod-pipeline"
    ManagedBy   = "terraform"
  }
}

provider "aws" {
  region              = var.region
  allowed_account_ids = [var.prod_account_id]
  default_tags {
    tags = local.tags
  }
}

module "base" {
  source = "../../modules/prod-pipeline-base"

  secret_admin_principal_arns  = var.secret_admin_principal_arns
  approver_iam_group_name      = var.approver_iam_group_name
  approver_permission_set_name = var.approver_permission_set_name
  tags                         = local.tags
}

# T-0084: the pipeline's roles. Their names are the module defaults, the same ones module.base composes into the bucket, key and secret
# policies; the starter_role_arn output checks the roles created against the ARNs those policies admit.
module "pipeline" {
  source = "../../modules/prod-pipeline"

  shared_account_id              = var.shared_account_id
  codeconnections_connection_arn = var.codeconnections_connection_arn
  approval_topic_arn             = var.approval_topic_arn
  artifact_bucket_arn            = module.base.artifact_bucket_arn
  artifact_kms_key_arn           = module.base.kms_key_arn
  terraform_vars_parameter_arn   = module.base.terraform_vars_parameter_arn
  pager_endpoint_parameter_arn   = module.base.pager_endpoint_parameter_arn
  github_token_secret_arn        = module.base.github_token_secret_arn
  tags                           = local.tags
}

# Kept here, not in outputs.tf, which is outside this card's files. The precondition fails the plan if the roles created differ from
# the ARNs the artifact bucket, key and secret policies admit (a precondition, not a check block, which tfsec cannot parse).
output "starter_role_arn" {
  description = "Put this in the repository variable AWS_PROD_PIPELINE_STARTER_ROLE_ARN (T-0079)."
  value       = module.pipeline.starter_role_arn

  precondition {
    condition = jsonencode(sort(values(module.base.pipeline_role_arns))) == jsonencode(sort([
      module.pipeline.pipeline_role_arn, module.pipeline.verify_role_arn, module.pipeline.deploy_role_arn,
    ]))
    error_message = "The roles created differ from the ARNs the artifact bucket, key and secret policies admit; keep the role names equal in both modules."
  }
}

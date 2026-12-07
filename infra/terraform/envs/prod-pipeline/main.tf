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

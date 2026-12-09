variable "region" {
  description = "Region of the AWS provider. The role is IAM, which is global, but a provider needs one. Prod runs in eu-west-1."
  type        = string
  default     = "eu-west-1"
}

variable "prod_account_id" {
  description = "The prod account id (the one allowed_account_ids pins). The apply runs with local administrator credentials in this account."
  type        = string
}

variable "shared_account_id" {
  description = "The club-shared account id: the management account that assumes the role. Its root is the trust's principal."
  type        = string
}

variable "admin_permission_set_names" {
  description = "Names of the club-shared Identity Center permission sets whose sessions may assume the role, for example the one the owner signs in with. Each becomes the pattern arn:<partition>:iam::<shared_account_id>:role/aws-reserved/sso.amazonaws.com/*AWSReservedSSO_<set>_???????????????? (the leading * covers the optional region segment and the 16 ? the per-provisioning id, so a re-provisioned permission set keeps working and a set named <set>_X does not match). No _, * or / in a name."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for n in var.admin_permission_set_names : can(regex("^[A-Za-z0-9+=,.@-]+$", n))])
    error_message = "admin_permission_set_names: a permission-set name may hold letters, digits and + = , . @ - only (no _, * or /)."
  }
}

variable "admin_role_arns" {
  description = "Extra ARN patterns of club-shared Identity Center roles, each arn:<partition>:iam::<shared_account_id>:role/aws-reserved/sso.amazonaws.com/<optional region>/AWSReservedSSO_<set>_<id> (a * may stand for the region segment or the id). Matched by ArnLike on aws:PrincipalArn, never named as principals. Prefer admin_permission_set_names."
  type        = list(string)
  default     = []
}

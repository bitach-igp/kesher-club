# T-1311: the access role the first envs/prod apply assumes. AWS creates OrganizationAccountAccessRole only in accounts the organization
# creates; prod joined by invitation, so it has none. AWS's documented fix is a role of that name that trusts the management account
# (club-shared). Keeping the name keeps every other reference true (zuz-deploy's guard, the prod pipeline's exempt roles, the SCP).
#
# Applied by hand with the owner's local administrator credentials in the prod account (no assume_role), local state. Once the
# guardrail SCP binds prod, every later apply of this root runs as this role itself, assumed from club-shared (docs/setup/prod-access.md).
# Nothing here is applied by a pipeline.

provider "aws" {
  region              = var.region
  allowed_account_ids = [var.prod_account_id]

  default_tags {
    tags = local.tags
  }
}

data "aws_partition" "current" {}

locals {
  # Named by every other prod reference (envs/prod, envs/prod-pipeline, modules/prod-pipeline-base, the SCP): a local, not a variable.
  role_name = "OrganizationAccountAccessRole"

  # T-1297's shape (break_glass_trust in envs/prod): the session name is chosen by the caller, so it is an audit aid, not an identity proof.
  session_name_pattern = "prod-access-*"

  partition  = data.aws_partition.current.partition
  sso_prefix = "arn:${local.partition}:iam::${var.shared_account_id}:role/aws-reserved/sso.amazonaws.com/"

  # One anchored pattern per permission set: club-shared's account, the aws-reserved/sso.amazonaws.com/ path, an optional region
  # segment (the leading *), AWSReservedSSO_<set>_ and the 16-character provisioning id.
  # Exactly 16 characters after the set name, as a provisioning id is, so a set called ZuzAdmin_X does not match ZuzAdmin (? is one character in ArnLike).
  provisioning_id_pattern = "????????????????"
  permission_set_patterns = [for n in var.admin_permission_set_names : "${local.sso_prefix}*AWSReservedSSO_${n}_${local.provisioning_id_pattern}"]
  principal_patterns      = concat(local.permission_set_patterns, var.admin_role_arns)

  tags = {
    Project   = "zuz"
    ManagedBy = "terraform"
    Root      = "prod-access"
  }
}

# A trust that names no principal pattern would let no one in, and one that names the prod account would let prod's own roles in.
resource "terraform_data" "accounts_differ" {
  lifecycle {
    precondition {
      condition     = var.prod_account_id != var.shared_account_id
      error_message = "prod_account_id equals shared_account_id: this root creates prod's way in for club-shared, so the two accounts must differ."
    }
  }
}

resource "terraform_data" "someone_may_assume" {
  lifecycle {
    precondition {
      condition     = length(var.admin_permission_set_names) + length(var.admin_role_arns) > 0
      error_message = "admin_permission_set_names and admin_role_arns are both empty: nobody could assume the role. Name the Identity Center permission set the owner signs in with."
    }
  }
}

# A principal inside prod would let prod's own roles walk into administration (the SSO pattern check below refuses it too; this says why).
resource "terraform_data" "role_arns_not_in_prod" {
  lifecycle {
    precondition {
      condition     = alltrue([for a in var.admin_role_arns : try(regex("^arn:[^:]+:iam::([0-9]{12}):", a)[0], "") != var.prod_account_id])
      error_message = "admin_role_arns names a principal inside the prod account; only club-shared Identity Center roles may assume the access role."
    }
  }
}

# Each element is one anchored club-shared Identity Center permission-set role pattern (T-1297's regex): club-shared's account, the
# aws-reserved/sso.amazonaws.com/ path (an optional region segment, or a * for it), AWSReservedSSO_<set name>_ and then a * or the 16 hex
# of the provisioning id. The set name holds no *, so a pattern cannot name every permission set. Anything else is refused.
resource "terraform_data" "role_arns_are_sso_roles" {
  lifecycle {
    precondition {
      condition     = alltrue([for a in var.admin_role_arns : can(regex("^arn:[a-z-]+:iam::${var.shared_account_id}:role/aws-reserved/sso\\.amazonaws\\.com/(\\*|\\*/|[a-z0-9-]+/)?AWSReservedSSO_[A-Za-z0-9+=,.@-]+_(\\*|[0-9a-f]{16})$", a))])
      error_message = "admin_role_arns must each be arn:<partition>:iam::<shared_account_id>:role/aws-reserved/sso.amazonaws.com/<optional region>/AWSReservedSSO_<set>_<id> (a * may stand for the region segment or the id; the set name may not contain _ or *): an Identity Center permission-set role of club-shared."
    }
  }
}

# The principal is club-shared's account root, narrowed by ArnLike on aws:PrincipalArn to the patterns above (not the role ARNs as
# principals: Identity Center roles carry a path and are recreated with a new suffix when the permission set is reprovisioned, which
# would break a principal-ARN trust). No aws:MultiFactorAuthPresent: an Identity Center session never carries it, and Identity Center
# enforces MFA itself (a precondition, docs/setup/prod-access.md).
data "aws_iam_policy_document" "trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "AWS"
      identifiers = ["arn:${local.partition}:iam::${var.shared_account_id}:root"]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:PrincipalArn"
      values   = local.principal_patterns
    }
    condition {
      test     = "StringLike"
      variable = "sts:RoleSessionName"
      values   = [local.session_name_pattern]
    }
  }
}

# Creating is the only path here. If the prod account already has a role of this name, the owner imports it first with a one-time
# `terraform import aws_iam_role.access OrganizationAccountAccessRole` (not an import block: Terraform allows those only in a root
# module, and tests/prod-access.tftest.hcl loads this root as a module; docs/setup/prod-access.md, step 0). Terraform then replaces its
# trust policy, max_session_duration and description with the values below; its other attached and inline policies are not managed
# here and stay.
resource "aws_iam_role" "access" {
  name                 = local.role_name
  description          = "T-1311: administration of the prod account from club-shared (Identity Center sessions), created by envs/prod-access."
  assume_role_policy   = data.aws_iam_policy_document.trust.json
  max_session_duration = 3600

  depends_on = [terraform_data.accounts_differ, terraform_data.someone_may_assume, terraform_data.role_arns_not_in_prod, terraform_data.role_arns_are_sso_roles]
}

resource "aws_iam_role_policy_attachment" "administrator" {
  role       = aws_iam_role.access.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/AdministratorAccess"
}

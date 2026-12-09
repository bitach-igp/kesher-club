terraform {
  required_version = ">= 1.7"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.80"
    }
  }

  # Local state on purpose (T-1311), as bootstrap/ does: prod credentials must not write club-shared's state bucket, and club-shared's
  # roles must not be needed to create the way in. Keep terraform.tfstate in the team password manager (docs/setup/prod-access.md).
}

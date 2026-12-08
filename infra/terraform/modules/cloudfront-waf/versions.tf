terraform {
  required_version = ">= 1.7"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.80"
      # T-1307: the WAF web ACL and the CloudFront resources; must be us-east-1. The bucket stays on the default provider.
      configuration_aliases = [aws.edge]
    }
  }
}

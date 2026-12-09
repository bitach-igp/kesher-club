# Plan-mode checks for modules/kms: the CloudFront Origin Access Control statement (T-0048).

mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
}

variables {
  name        = "zuz-test-s3"
  description = "test"
}

run "no_cloudfront_by_default" {
  command = plan

  module {
    source = "./modules/kms"
  }

  assert {
    condition     = length([for s in data.aws_iam_policy_document.key.statement : s if s.sid == "CloudFrontOriginAccessControl"]) == 0
    error_message = "CloudFront gets nothing unless a distribution is named"
  }
}

run "named_distribution_may_decrypt_only_through_its_arn" {
  command = plan

  module {
    source = "./modules/kms"
  }

  variables {
    cloudfront_distribution_arns = ["arn:aws:cloudfront::111111111111:distribution/E000000000000"]
  }

  assert {
    condition     = length([for s in data.aws_iam_policy_document.key.statement : s if s.sid == "CloudFrontOriginAccessControl"]) == 1
    error_message = "one CloudFront statement"
  }

  assert {
    condition = alltrue([for s in data.aws_iam_policy_document.key.statement : (
      toset(s.actions) == toset(["kms:Decrypt", "kms:GenerateDataKey*"]) &&
      toset(one(s.principals).identifiers) == toset(["cloudfront.amazonaws.com"]) &&
      one(s.condition).variable == "AWS:SourceArn" && toset(one(s.condition).values) == toset(["arn:aws:cloudfront::111111111111:distribution/E000000000000"])
    ) if s.sid == "CloudFrontOriginAccessControl"])
    error_message = "decrypt and data-key only, for the CloudFront service, conditioned on the distribution ARN"
  }
}

# T-1341: the accounts a key names are readable per module, so an env's test can assert each key apart.
run "cross_account_ids_output_is_empty_when_unset" {
  command = plan

  module {
    source = "./modules/kms"
  }

  assert {
    condition     = length(output.cross_account_ids) == 0
    error_message = "a key shared with no account outputs an empty list"
  }
}

run "cross_account_ids_output_equals_the_input" {
  command = plan

  module {
    source = "./modules/kms"
  }

  variables {
    cross_account_ids = ["222222222222"]
  }

  assert {
    condition     = toset(output.cross_account_ids) == toset(["222222222222"]) && length(output.cross_account_ids) == 1
    error_message = "the output names exactly the accounts given"
  }
}

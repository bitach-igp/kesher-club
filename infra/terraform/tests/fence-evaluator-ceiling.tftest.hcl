# T-1404 (split out of T-1401): the fence evaluator's Allow ceiling. With `ceiling = true` the policy is read as a permissions boundary: a
# probe is refused when no Allow statement covers it (Action or NotAction, Resource or NotResource) or when a Deny matches. With it off (the
# default) Allow statements are ignored, as for the Deny-only fences. No provider is involved; nothing reaches AWS.

variables {
  list_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Sid = "Ceiling", Effect = "Allow", Action = ["ecr:*", "logs:*"], Resource = ["*"] },
      { Sid = "NoDeleteGroups", Effect = "Deny", Action = ["logs:DeleteLogGroup"], Resource = ["*"] },
    ]
  })
  not_action_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Sid = "Ceiling", Effect = "Allow", NotAction = ["iam:*", "ec2:*"], Resource = ["*"] }]
  })
  scoped_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Sid = "Ceiling", Effect = "Allow", Action = ["s3:*"], NotResource = ["arn:aws:s3:::legacy-*"] }]
  })
  probes = {
    in_list_allowed       = { action = "ecr:GetAuthorizationToken", resource = "*", denied = false }
    in_list_but_denied    = { action = "logs:DeleteLogGroup", resource = "arn:aws:logs:eu-west-1:111111111111:log-group:/zuz/x", denied = true }
    outside_list_refused  = { action = "route53:ChangeResourceRecordSets", resource = "arn:aws:route53:::hostedzone/Z0", denied = true }
    other_outside_refused = { action = "sqs:SendMessage", resource = "arn:aws:sqs:eu-west-1:111111111111:q", denied = true }
  }
}

run "an_action_no_allow_covers_counts_as_denied" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling     = true
    policy_json = var.list_policy
    probes      = var.probes
  }

  assert {
    condition     = length(output.mismatches) == 0 && contains(output.refused_by["outside_list_refused"], "(no Allow)") && !contains(output.refused_by["in_list_but_denied"], "(no Allow)") && contains(output.refused_by["in_list_but_denied"], "NoDeleteGroups")
    error_message = "outside the Allow list is refused with no Allow; inside it only a Deny refuses (got: ${join(", ", output.mismatches)})"
  }
}

run "without_the_ceiling_allow_statements_are_ignored" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    policy_json = var.list_policy
    probes      = var.probes
  }

  assert {
    condition     = jsonencode(output.mismatches) == jsonencode(["other_outside_refused", "outside_list_refused"]) && output.verdicts["in_list_but_denied"] == true && output.verdicts["in_list_allowed"] == false
    error_message = "with the ceiling off only the Deny judges: the two actions outside the list are let through (got: ${join(", ", output.mismatches)})"
  }
}

run "a_not_action_allow_covers_everything_but_the_listed_services" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling     = true
    policy_json = var.not_action_policy
    probes = {
      sqs_covered = { action = "sqs:SendMessage", resource = "*", denied = false }
      iam_refused = { action = "iam:PutRolePolicy", resource = "*", denied = true }
      ec2_refused = { action = "ec2:RunInstances", resource = "*", denied = true }
    }
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "NotAction allows every action but iam and ec2 (got: ${join(", ", output.mismatches)})"
  }
}

run "an_allow_with_a_not_resource_covers_only_the_other_resources" {
  command = plan

  module {
    source = "./tests/fence-evaluator"
  }

  variables {
    ceiling     = true
    policy_json = var.scoped_policy
    probes = {
      zuz_bucket_allowed  = { action = "s3:GetObject", resource = "arn:aws:s3:::zuz-prod/x", denied = false }
      legacy_bucket_unset = { action = "s3:GetObject", resource = "arn:aws:s3:::legacy-state/x", denied = true }
    }
  }

  assert {
    condition     = length(output.mismatches) == 0
    error_message = "the NotResource Allow does not cover the legacy bucket (got: ${join(", ", output.mismatches)})"
  }
}

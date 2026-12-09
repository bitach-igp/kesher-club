output "access_role_arn" {
  description = "The role envs/prod's first apply assumes (assume_role_name is its name) and every later envs/prod-access apply assumes from club-shared."
  value       = aws_iam_role.access.arn
}

output "access_role_name" {
  description = "Pass this as -var assume_role_name=... to the first envs/prod apply."
  value       = aws_iam_role.access.name
}

output "session_name_pattern" {
  description = "The role session name a caller must use (sts:RoleSessionName)."
  value       = local.session_name_pattern
}

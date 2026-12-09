output "key_arn" {
  value = aws_kms_key.this.arn
}

output "key_id" {
  value = aws_kms_key.this.key_id
}

output "alias_name" {
  value = aws_kms_alias.this.name
}

output "cross_account_ids" {
  value = var.cross_account_ids
}

output "cross_account_via_services" {
  value = var.cross_account_narrow ? var.cross_account_via_services : []
}

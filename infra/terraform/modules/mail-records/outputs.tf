output "spf" {
  value = local.spf
}

output "dmarc_policy" {
  value = var.dmarc_policy
}

output "apex_txt" {
  description = "The values of the one apex TXT record set: the SPF string, then the site verifications (T-1367)."
  value       = local.apex_txt
}

output "mx" {
  description = "The apex MX values, '<priority> <host>' (T-1367); empty when none."
  value       = [for m in var.mx_records : "${m.priority} ${m.host}"]
}

output "extra_dkim_names" {
  description = "The names of the extra DKIM TXT records (T-1367)."
  value       = [for k in sort(keys(var.extra_dkim)) : "${k}._domainkey.${var.domain}"]
}

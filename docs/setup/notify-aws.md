# Amazon SES and End User Messaging SMS: identity, DNS and send permission (T-1153)

T-1150 and T-1151 built the adapters and T-1152 binds them (`provider_notify_email = "ses"`, `provider_notify_sms = "eum-sms"`). This
card adds what AWS needs before they can send: a verified sending identity, the DNS that proves and aligns it, and the IAM permission
on the api and worker task roles. **Nothing here applies until an operator runs `terraform apply`**; merging the card changes no
account. Everything is off by default (`ses_enabled = false`, no SES record, no policy).

## What Terraform creates

| Where | What |
|---|---|
| `modules/ses`, from `envs/staging` and `envs/prod` when `ses_enabled = true` | SES domain identity for `var.domain` in `ses_region`, Easy DKIM (2048-bit), custom MAIL FROM `mail.<domain>`, configuration set `zuz-<env>` (the identity's default; reputation metrics on, bounce and complaint suppression), and the task policy |
| `modules/mail-records`, from `envs/shared` | Per identity: three DKIM CNAMEs (`<token>._domainkey.<domain>` to `<token>.dkim.amazonses.com`), an MX on the MAIL FROM domain (`10 feedback-smtp.<region>.amazonses.com`) and its SPF TXT (`v=spf1 include:amazonses.com ~all`) |

SPF for SES lives on the MAIL FROM subdomain, not the apex. The apex SPF still lists only Postmark (`spf.mtasv.net`); add a sender
there only if it sends as the bare domain. Postmark's records (apex SPF, DKIM TXT, `pm-bounces` return path) are unchanged while
`provider_notify_email = "postmark"` stays selectable. DMARC stays relaxed (no `aspf` or `adkim`): the MAIL FROM and return-path
domains are subdomains, so DMARC passes on DKIM alone if SPF alignment fails.

## Send permission

The inline policy goes to the `api` and `worker` task roles of every market through the ecs-service module's `task_policy_json`. The
authorisation service (`jit`) is given none: it runs notify on `sim`.

| Action | Resources |
|---|---|
| `ses:SendEmail` | the domain identity ARN and the configuration set ARN of that environment, nothing else |
| `sms-voice:SendTextMessage` | only the ARNs listed in `eum_send_resource_arns` (the origination identity: phone number, sender ID or pool; and the configuration set or opt-out list if used). No ARN, no statement |

No wildcard resource and no secret: the adapters sign with the task role. `eum_send_resource_arns` takes full ARNs and refuses `*`.
The SMS statement is built by the same module, so it takes effect with `ses_enabled = true`.

## Order of operations (a person, not an agent)

1. **Region.** The environments run in eu-west-1 (T-1308). `SES_REGION` and `EUM_REGION` come only from `ses_region` and
   `eum_region`; nothing falls back to the stack region, so pass the region you mean (`ses_enabled = true` without `ses_region` fails the
   plan; nothing checks `eum_region`). The Organization's guardrail allows only `allowed_regions` (`envs/shared`, default `eu-west-1`, `eu-central-1` and
   `us-east-1`; it binds staging, and prod once `attach_region_scp_to_prod` is set, T-1306). If
   `ses_region` is elsewhere, add it there and apply `envs/shared` first, or SES calls are denied.
2. **Apply the environment** with `-var ses_enabled=true -var ses_region=<region>` (and `-var 'eum_send_resource_arns=["arn:..."]'`
   once the origination identity exists). Read `terraform output ses_identity`.
   `ses_enabled = true` without `ses_region` (unset or empty) fails the plan in both roots (`terraform_data.ses_region_required`, T-1172),
   because the identity would land in the stack region while `SES_REGION` stayed unset; with it set, the identity and the adapter's
   `SES_REGION` name the same region.
3. **Publish the DNS.** Paste that object into `envs/shared` as `ses_identities`, under `staging` or `prod`, and apply `envs/shared`.
   The three DKIM tokens exist only after step 2, which is why the zone is applied second. Check the domain shows `DKIM: SUCCESS` and
   `MAIL FROM: SUCCESS` in the SES console (`aws sesv2 get-email-identity --email-identity <domain> --region <region>`).
4. **Production access** (a person, per region): until SES leaves its sandbox it sends only to verified recipients, about 200 a day. File
   the request with a use-case description (transactional one-time codes, receipts and statements to members who signed up).
5. **Bind the adapter**: `provider_notify_email = "ses"`, `ses_region`, `ses_from` (an address under the identity's domain),
   `ses_templates`, and `ses_configuration_set = "zuz-<env>"` (the module's `configuration_set_name`; another name is denied by the
   policy). Same for SMS: `provider_notify_sms = "eum-sms"` with `eum_region`, `eum_origination_identity`, `eum_sms_templates`.
6. **DMARC**: read the aggregate reports for two clean weeks, then raise `dmarc_policy` as in `docs/setup/domain.md`.

## Prod's shared identity and number

In prod the SES identity and the toll-free SMS number that the legacy system and ZuZ share must not be managed by `envs/prod`. Today
`eum_send_resource_arns` covers the SMS number only, and `envs/prod` has no variable for an existing SES identity (T-1318 adds
`shared_ses_identity_arn` and the send-only carve-out). Until T-1318 lands, do not set `ses_enabled` in prod: `module.ses` would create
an identity that collides with the shared one.

## Not here

The event destination that feeds delivery status (T-1154), the SMS origination identity and sender ID registration, SES production
access, and any change to the Postmark records.

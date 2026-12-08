# Domain and mail records (T-0057)

The public zone lives in club-shared (`envs/shared`). Everything under it (the API hosts, `app.`, `console.`, `admin.`, `vpn.`)
is written by the environment roots; the mail and certificate records below are written by the shared root.

## Order

1. **Choose and buy the domain.** Nothing in Terraform can do this. Until you pass it, `envs/shared` refuses the
   `zuz.example` placeholder (and the `.example` root e-mails of the member accounts).
2. **Apply `envs/shared`** with `-var root_domain=<domain>`, `-var dmarc_report_address=<mailbox>` (see `docs/setup/release.md` step 3).
   It creates the zone and, in it: an SPF record that allows Postmark (`include:spf.mtasv.net`), a DMARC record at `p=none` with
   aggregate reports to your mailbox, the Postmark return-path CNAME (`pm-bounces.<domain>` to `pm.mtasv.net`), and CAA records that
   allow only Amazon's certificate authorities (`amazon.com`, `amazontrust.com`; ACM issues the certificates).
3. **Delegate** the domain to the zone's name servers (`terraform output hosted_zone_name_servers`) at the registrar. Nothing resolves
   until you do.
4. **Create the sender in Postmark** for the domain. Postmark shows a DKIM selector and a public-key TXT value: apply `envs/shared`
   again with `-var 'postmark_dkim={selector="<selector>",value="<value>"}'` and verify the sender in Postmark.
5. **Raise DMARC** to `quarantine` (`-var dmarc_policy=quarantine`) after two clean weeks of aggregate reports, and to `reject` once no
   legitimate mail fails. Read the reports before each step.

## What each record does

| Record | Purpose |
|---|---|
| SPF (apex TXT) | names who may send as the domain; everything else soft-fails |
| DKIM (`<selector>._domainkey`) | Postmark signs outgoing mail; receivers check the signature |
| DMARC (`_dmarc`) | tells receivers what to do when SPF and DKIM both fail, and where to report |
| Return path (`pm-bounces`) | bounces come back to Postmark; DMARC alignment is relaxed because this is a subdomain of the From domain |
| CAA (apex) | only the listed authorities may issue certificates for the domain and its subdomains |

A DKIM key longer than 255 characters (a 2048-bit key) is split into quoted strings automatically. Until step 4 is done, mail sent through Postmark fails DMARC (harmless at `p=none`; do not raise the policy before the sender is verified).
The apex of each environment is an alias of that environment's static web distribution (T-1178, see below), written by the environment root.
Records for a second sender (a support desk, a newsletter) are added by extending `spf_includes` in `modules/mail-records` through a card.

## The apex serves the static site and `.well-known` (T-1178)

Apple (`apple-app-site-association`) and Google (`assetlinks.json`) fetch `https://<apex>/.well-known/...` over HTTPS and do **not** follow
a redirect. The entitlements and the Android filter name the apex `zuzime.com`, so each environment root now makes its apex
(`var.domain` itself) an alias of the same CloudFront distribution that serves `app.<domain>`:

| Environment | `domain` variable | Apex serving the files |
|---|---|---|
| prod | `zuzime.com` | `https://zuzime.com/.well-known/...` (and `app.zuzime.com`, unchanged) |
| staging | `staging.zuzime.com` | `https://staging.zuzime.com/.well-known/...` (the host the `review` build uses; `app.staging.zuzime.com`, unchanged) |

- **Certificates (T-1307).** Each environment has two ACM certificates with the same names, `domain_name = var.domain` (the apex) and the SAN
  `*.<domain>`: one in the stack's region (`var.region`) for the ALBs and the Client VPN, and one in us-east-1 (`var.edge_region`, the `aws.edge`
  provider) for CloudFront, which takes certificates (and CLOUDFRONT-scope WAF) only there. Both cover the apex and `app.`; a wildcard alone would
  not cover the apex, the certificate's own name does. ACM's DNS validation CNAME is per domain and account and works in any region, so both
  certificates validate through the one set of records (`aws_route53_record.acm_validation`).
- **Records.** `aws_route53_record.web_apex`: an `A` and an `AAAA` alias to the distribution, in the zone in `club-shared`. The apex keeps its
  SPF, CAA and any other records; an alias A/AAAA beside them is fine, but the apex must not hold a CNAME.
- **No redirect.** There is no apex-to-`app.` redirect and no CloudFront function on `/.well-known/*`. The only redirect is CloudFront's
  `http` to `https` (port 80), which Apple and Google do not use. `deploy-web.yml` uploads the AASA file as `application/json` and `assetlinks.json` as `application/json`.
- **Not yet real.** The Apple Team ID and the Android fingerprint in `apps/web/src/app-ids.ts` are still placeholders (a `production` or `staging`
  site build refuses them), so the files themselves do not exist on the site until a person fills them in and runs `deploy-web`.
  Note that the distribution answers a missing path with `index.html` and status 200 (single-page fallback): check the body and the content type, not only the status.

### Owner steps

1. Delegation: `zuzime.com` must already be delegated to the zone in `club-shared` (step 3 above). `staging.zuzime.com` is a name in the same zone, so it
   needs no second delegation; the staging root writes its records into that zone through the shared CI role (which may change records only under `staging.<root_domain>`;
   the apex of staging is exactly that name). Keep `domain = "staging.zuzime.com"` in the staging variables and `domain = "zuzime.com"` in prod.
2. Apply order: `envs/shared` (zone, if not yet), then `envs/staging`, then `envs/prod`. Each apply updates the distribution's aliases in place
   (CloudFront takes some minutes), then writes the two apex records. CloudFront refuses an alias that another distribution in any account already
   holds; if the apply says so, remove the old alias first. Do not apply before the zone is delegated: the certificate would not validate.
3. Deploy the site (`deploy-web`) once `app-ids.ts` holds the real Team ID and fingerprint (`docs/setup/mobile-release.md`).
4. Verify with no redirect followed (`curl` does not follow without `-L`; do not add it):

   ```
   curl -sSI https://zuzime.com/.well-known/apple-app-site-association
   curl -sSI https://zuzime.com/.well-known/assetlinks.json
   curl -sSI https://staging.zuzime.com/.well-known/apple-app-site-association
   ```

   Each must answer `HTTP/2 200` (not 301 or 302), `content-type: application/json`, and no `location` header. Then
   `curl -sS https://zuzime.com/.well-known/apple-app-site-association` must show JSON naming the app id, not the HTML of the site.

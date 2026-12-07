# Crowded white-label: what shows Zuz and what shows Crowded

Source: the 2026-12-01/02 Crowded calls and [README.md](README.md). Card T-1191, requirement REQ-CRD-011.

## Shows Zuz
- Every string in the mobile catalogues (English and Hebrew) and in the web copy. A test scans them and fails on "Crowded" in any case or a Crowded domain.
- The card face in the app: its view model carries the brand `Zuz` and has no field for the issuer's name.
- A Zuz-branded system replaces logging into Crowded directly. Nothing in this repo builds that front end.

## Shows Crowded
- Apple Wallet and Google Wallet sheets: the sheet shows the card issuer, which is Crowded, unless a dedicated BIN is bought.
- Known limit: the dedicated BIN costs $5,000 a month, is NOT contracted and is deferred by the owner. Member-facing copy must not promise that the wallet shows Zuz (a test checks the add-to-wallet copy).

## Where the word is allowed
Code, logs and `docs/` only. The web scan keeps a path allowlist in `apps/web/src/brand-copy.test.ts`; a new use needs a visible edit there.

## Sandbox to production (T-1192, REQ-INS-028)
Moving the per-diem and card binding from the sandbox to production changes configuration and the recorded approval only. The same adapter
classes resolve, over one client, and the same contract suites (`memberAccountContract`, `memberCardContract`) pass; no adapter reads which
environment it is in. What changes: `CROWDED_BINDING=live` (the recorded mode), `CROWDED_BASE_URL` and `CROWDED_API_TOKEN`. A test builds
both bindings and diffs the resolved graphs. Missing URL, token or `CROWDED_MEMBER_HMAC_KEY` stops the process at boot; there is no fallback.

- The `provider_binding` approval for `live` stays a human step: the env switch only changes the label and logs a warning.
- UNVERIFIED with Crowded: the production host (not documented; the owner supplies it as `CROWDED_BASE_URL`), how production tokens are
  issued, and whether the sandbox mirrors production behaviour for the per-diem and card routes (README question 15).
- Zvi's front end talks to Zuz's API only (the send flow), never to Crowded's hosted pages or login. The hosted bank-application form stays
  Crowded's (REQ-INS-022) and is the one place the provider's own page shows.

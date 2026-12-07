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

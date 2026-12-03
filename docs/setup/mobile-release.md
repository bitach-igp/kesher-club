# Mobile release: ids, EAS builds, store accounts and review (T-0058)

Operator runbook for getting a signed Zuz build of `apps/mobile` to TestFlight, Google Play internal testing and, later, review.
Items marked **H** need a person with an account; the agent pipeline cannot do them and must never contact Apple, Google or Expo.
Items marked **verify** are from memory of the stores' published rules and were not checked against the current text.
Nothing here was run: no build has been made, no store was contacted, no device was used.

Plan context: `docs/ops/phase-1-rollout-plan.md` workstreams W2 and W3. Native bindings (passkeys, secure store, push) are T-0059 and
are **not** in a build made from this card; a build from here cannot sign in with a real passkey yet.

## 1. Identifiers (owner decision D1, confirmed 2026-12-03; they cannot change after publish)

| What | Value | Where it is written |
|---|---|---|
| Product and display name | `Zuz` | `apps/mobile/app.json` `expo.name` |
| iOS bundle identifier | `com.zuzime.app` | `expo.ios.bundleIdentifier`; `apps/web/src/app-ids.ts` `iosBundleId` |
| Android package | `com.zuzime.app` | `expo.android.package`; `apps/web/src/app-ids.ts` `androidPackage` |
| URL scheme | `zuz` | `expo.scheme` (the old `kesher` scheme is gone; no alias is kept) |
| Launch domain | `zuzime.com` | associated domains below |
| API (production) | `https://api.zuzime.com` | `eas.json` `production`, enforced by `src/config.ts` |
| iOS associated domains | `webcredentials:zuzime.com`, `applinks:zuzime.com` | `expo.ios.associatedDomains` |
| Android app link | `https://zuzime.com/r*`, auto-verified | `expo.android.intentFilters` |

A test (`apps/mobile/src/config.test.ts`) fails if `app.json` and `apps/web/src/app-ids.ts` disagree on the two ids, or if the
associated domains drift from the two above. The Expo `slug` stays `kesher-club` (it names the EAS project, so it is chosen once
at `eas init`; renaming the product everywhere else is T-0747).

## 2. What the web site still needs from a person

`apps/web` renders `/.well-known/apple-app-site-association` and `/.well-known/assetlinks.json` from `apps/web/src/app-ids.ts`. After
this card two of its four fields are real. The other two are **placeholders on purpose** (an invented value would break passkeys and
universal links silently) and a staging or production site build refuses them until they are set:

| Field | Input | Where a person gets it |
|---|---|---|
| `appleTeamId` | The 10-character Apple Team ID (upper-case letters and digits) | developer.apple.com, Membership details (**H**, after enrolment) |
| `androidCertSha256` | SHA-256 fingerprint(s) of the signing certificate, 32 colon-separated hex bytes each | Play Console, the app, Setup, App signing: "App signing key certificate" SHA-256 (the key Google signs releases with). Add the "Upload key certificate" too while testing from an uploaded build. `eas credentials` shows the upload key's fingerprint (**H**) |

Change only those two fields in `apps/web/src/app-ids.ts` (and remove `PLACEHOLDER` from them), run `node --test tools/release/*.test.mjs`
and the web tests (`pnpm --filter @kesher/web test`; the test that says the two stay placeholders must then be updated honestly),
and redeploy the site with `deploy-web`. `mobile-build.yml` refuses a `production` build while `app-ids.ts` still contains
`PLACEHOLDER`.

**The files must be served at `https://zuzime.com/.well-known/...`** (the apex), because that is the domain in the entitlements.
Today the site is published at `app.<domain>` (`infra/terraform/envs/prod/main.tf`), and the apex web record is explicitly not
written (`docs/setup/domain.md`). **Open item for the owner (H, infra):** serve the same files on the apex (or change the
associated domains to `app.zuzime.com`, which would need a new decision, since that is not what was confirmed). Until the apex
serves them, passkeys and links on a device do not work. Apple also requires the AASA file over HTTPS with no redirect, as
`application/json` (**verify**); `deploy-web.yml` already sets that content type.

Related and also open: `EXPO_PUBLIC_LEGAL_BASE_URL` (optional) is the web base the app builds request links and legal links on.
It is deliberately **not** set in `eas.json`: it must be the apex (`https://zuzime.com`) for a request link to open the app, and
the apex serves nothing yet. Set it per profile once it does.

The Android filter claims only `/r` (the request link, `/r#token`). The AASA file claims every path except `/`, `/support` and
`/legal*`. They are wider on iOS than on Android; narrowing the AASA file to `/r` is a small follow-up in `apps/web/src/well-known.ts`
(see `apps/web/README.md`).

## 3. Build profiles (`apps/mobile/eas.json`)

Each profile sets exactly two build-time values; there are no secrets in the file (a test checks). The app refuses a bad pair at
start (`apps/mobile/src/config.ts`): a `prod` build takes `https://api.zuzime.com` only, no other environment may use that host,
and `staging` and `preview` take an https host under `zuzime.com`.

| Profile | For | Distribution | `EXPO_PUBLIC_APP_ENV` | API | Update channel |
|---|---|---|---|---|---|
| `development` | Dev client for the team (T-0059 passkeys need one) | internal | `development` | staging | `development` |
| `preview` | Internal testers, ad hoc iOS and APK | internal | `preview` | staging | `preview` |
| `review` | **The build App Review and Play review get (D4, section 8)** | store | `staging` | staging | `review` |
| `production` | The release to the closed cohort and after | store | `prod` | `api.zuzime.com` | `production` |

`review` is a fourth profile beyond the card's three: an internal-distribution build cannot be submitted to App Review, and the
`production` profile is (by the config rule) bound to the production API. The staging API URL `https://api.staging.zuzime.com`
follows the repository's convention (`api.` under the environment domain `staging.<root>`) and is **verify**: staging has not been
deployed (T-0060). If it differs, change it in `eas.json` and in `STAGING_API_URL` (`src/config.ts`); the test compares them.

**Over-the-air updates.** `expo.runtimeVersion` is `{ "policy": "appVersion" }`, so an update can only reach a binary with the same
app version, and each profile has its own channel, so a `preview` update never reaches `production`. Only JavaScript and assets may
go by update; a native change (a new module, a permission, an entitlement, an id) needs a new build and a new app version. The
`expo-updates` package is **not installed** by this card (it adds a native module, which is T-0059's side) and `eas update:configure`
has not been run, so no update can reach a build yet. Decide with T-0059 whether phase 1 ships updates at all; the store rules on
downloaded code (**verify**) allow JavaScript updates that do not change the app's purpose.

## 4. Apple: H items

1. Enrol the organization (Zuz, LLC) in the Apple Developer Program: legal entity name, a D-U-N-S number that matches, a website on
   `zuzime.com`, a `zuzime.com` e-mail. Lead time is often a week or more (**verify**). Two people get App Store Connect access.
2. Note the **Team ID** (section 2) and put it into `apps/web/src/app-ids.ts`.
3. Register the App ID `com.zuzime.app` with the capabilities **Associated Domains** and **Push Notifications**
   (`eas build` can do this itself with the credentials below). The bundle id cannot be changed afterwards.
4. In App Store Connect create the app record: name Zuz, bundle id `com.zuzime.app`, primary language, SKU.
5. Create an **App Store Connect API key** (Users and Access, Integrations) for EAS, with the App Manager role, and keep the `.p8` file
   out of the repository (section 6).
6. TestFlight: add the internal testers (the team), later an external group for the cohort. The first external build goes through a
   beta review (**verify**).
7. Questionnaires in App Store Connect: App Privacy (section 7), export compliance (the app uses only the system's HTTPS and
   passkey cryptography; answer the encryption question yourself, `ITSAppUsesNonExemptEncryption` is deliberately **not** set in
   `app.json`; **verify** the current wording), age rating, content rights, category Finance.
8. Financial-services declarations and the publisher's authority: **verify** with counsel before submitting (rollout plan 3.6).

## 5. Google Play: H items

1. Create a Play Console **organization** account for Zuz, LLC and complete identity verification. A new account may have to run a
   closed test with a minimum number of testers for a minimum number of days before production access (**verify** the current
   numbers). Two people get access.
2. Create the app: name Zuz, package `com.zuzime.app` (entered at the first upload; the package cannot be changed afterwards).
3. Turn on **Play App Signing** at the first upload and read the **App signing key certificate** SHA-256 (section 2). Put it into
   `apps/web/src/app-ids.ts`.
4. Create a **service account** for EAS to upload (Setup, API access) with release permissions, and keep its JSON key out of the
   repository (section 6). The very first upload of an app must be done by hand in the console (**verify**; the API may refuse it).
5. Fill the forms: Data safety (section 7), content rating, target audience (adults), financial features declaration (**verify**;
   rollout plan 3.6), privacy policy URL (T-0048 page on `zuzime.com`), ads (none), app access (section 8).
6. Internal testing track first; then closed testing with the cohort.

## 6. Expo and GitHub: H items, and how to produce signed artifacts

1. Create the Expo organization account and a project for `apps/mobile`. From `apps/mobile` run `eas init` once (a person, logged in),
   and commit the `extra.eas.projectId` it writes into `app.json` (the only change an operator makes to that file; it is not a secret).
2. Create an **Expo access token** for a robot user (Expo, Access tokens). Add it as the secret **`EXPO_TOKEN`** on **both**
   GitHub environments (Settings, Environments), never as a repository secret, never in a file:
   - `mobile-staging` (builds `development`, `preview`, `review`), no reviewers needed;
   - `mobile-prod` (builds `production`), with **required reviewers**, so a pushed tag still waits for a person.
3. Store credentials live in **Expo's credential store**, not in GitHub and not in the repository. A person runs, from `apps/mobile`,
   `eas credentials` (or the first interactive `eas build --profile production --platform ios`) and signs in to Apple with the App
   Store Connect API key; EAS then creates the distribution certificate and provisioning profile. For Android the first
   `eas build --platform android` creates the **upload keystore** in the credential store; download a backup once and keep it in the
   organization's password manager (**H**). Add the Play service account key the same way.
4. Build with the workflow, not from a laptop, so every store build comes from `main`:
   - Actions, `mobile-build`, **Run workflow from main**, choose the profile and platform; or
   - push a tag `mobile-v<major>.<minor>.<patch>` on a commit that is on `main` (builds `production` for both platforms).
   The workflow checks the release files (`src/config.test.ts`), refuses a `production` build while the site ids hold a placeholder,
   and queues the build on EAS with `--no-wait`. It never submits. It never runs for a pull request, a fork or a branch push.
5. The signed artifact is a `.ipa` and an `.aab` (store) or an installable `.apk` (preview) on expo.dev. Upload to TestFlight and Play
   internal testing with `eas submit` run by a person, or by hand through the consoles.
6. First end-to-end check for a person (rollout plan 2.1): one `eas build` per platform completes and installs. **Not done.**

Version numbers: `appVersionSource` is `remote` and `production` auto-increments the build number on EAS; the marketing version is
`expo.version` in `app.json`.

## 7. Privacy: the one source table for the store labels (rollout plan 3.3)

This table is the single source for Apple's App Privacy answers and Google's Data safety form, and for `expo.ios.privacyManifests` in
`app.json` (a test checks that every manifest type appears below). It is a **draft by the agent pipeline from the code and the
plan**, not from a review of the deployed API's stored fields or of the T-0059 bindings: **H must confirm each row against what is
really collected before filling either form.** Nothing is used for tracking or advertising, and no data is sold or shared with
third parties for their own use. Where a service provider processes data for us (the bank partner, SMS and e-mail delivery) Apple
and Google treat that as collection by us, not as sharing (**verify** the current definitions).

| Data | Why collected | Apple manifest type | Apple label | Google Data safety type | Linked to the person | When |
|---|---|---|---|---|---|---|
| Name | Account, sending and receiving, receipts | `NSPrivacyCollectedDataTypeName` | Contact Info, Name | Personal info, Name | Yes | Sign-up and profile |
| E-mail address | Account, receipts, notices | `NSPrivacyCollectedDataTypeEmailAddress` | Contact Info, Email Address | Personal info, Email address | Yes | Sign-up, profile |
| Phone number | Sign-in code, recipient lookup, notices | `NSPrivacyCollectedDataTypePhoneNumber` | Contact Info, Phone Number | Personal info, Phone number | Yes | Sign-up; a recipient's number when the member picks or types one |
| Device and install id, push token | Passkey and session binding, fraud limits, push delivery | `NSPrivacyCollectedDataTypeDeviceID` | Identifiers, Device ID | Device or other IDs | Yes | After sign-in; push token once T-0059 registers it (removed on sign-out) |
| Financial info (balances, transfers, payment methods as the API stores them; never card numbers in the app) | The product's money features, when switched on | `NSPrivacyCollectedDataTypeOtherFinancialInfo` | Financial Info, Other Financial Info (and Payment Info if the bank partner's flow collects it in the app: **verify**) | Financial info, Other financial info | Yes | Only for members whose money features are on |
| Precise location, once | Emergency help: shares one fix when the member turns it on | `NSPrivacyCollectedDataTypePreciseLocation` | Location, Precise Location | Location, Precise location | Yes | Only on the emergency screen, only when the member opts in |
| A picked contact (name, number) | Choose a recipient | none beyond Name and Phone Number above | Contact Info (as above); Contacts is **not** collected, since the app reads one contact the member chooses, not the list | Contacts: not collected (**verify**) | Yes | Only when the member picks one |
| Identity documents, selfie | KYC for money features | not in the app: **verify** whether the provider's flow runs in the app (T-1112) and add the type if so | (Sensitive Info, Other) | (Personal info, Other) | Yes | Not in phase 1 |
| Diagnostics, crash logs | none collected in the app today | none | none | none | | |

Security practices answers (Google): data encrypted in transit (yes); a way to request deletion (yes: close account, `app/settings/close.tsx`;
**verify** that it deletes or anonymises, rollout plan 3.2). Required-reason API entries in `app.json` (user defaults, file timestamp,
boot time, disk space) are the set the React Native and Expo runtime need (**verify** against the build's own generated report, and
against each module T-0059 adds).

Permission strings in `app.json` (English only for now; localized strings are a follow-up):
Face ID, contacts (one contact), location when in use (emergency). **No camera, photo library, microphone, Bluetooth or tracking string
is declared**, because no screen uses them; adding one is a new decision. Android declares `POST_NOTIFICATIONS` and `USE_BIOMETRIC`
only. T-0059 must remove any of these its bindings turn out not to use: an unused permission string is a review question.

## 8. How an Apple or Google reviewer sees the app (decision D4, taken 2026-12-03)

**Approach:** submit the **`review`** build, which is a store-distribution build **pointed at staging, with the simulators on**,
together with plain review notes. The app has no knowledge of simulators; staging runs them (production forbids them, T-0040/T-0043),
so a reviewer can create an account and use every screen that is on, without real money, real KYC or a real bank.

What the reviewer sees:

- The money features (add money, wallet, send, card, donation receipt) are **dark by default and hidden by the capability gate**:
  `GET /me/capabilities` reports them off, and the app shows no button and no "coming soon" text for an off feature (T-1113, T-1173).
  Flags are global (`config/flags.json`).
- **There is no per-account flag override today, and nothing may be promised to a store about one.** The review notes must say
  the build shows the phase 1 features that are switched on for everyone, and must not claim that a reviewer's account has features
  others do not. If Apple or Google asks to see money movement, the answer is a **demo video from staging with the money flags on in
  staging**, an owner decision per request, not an account setting. If the owner later wants a reviewer-only override, that is a new
  card with its own review (it is an authorization feature).
- Sign-in: a reviewer cannot be handed a passkey. Candidate path, **verify on the deployed staging (T-0060) before relying on it**:
  sign up with any phone number and the staging simulator's fixed one-time code (`SIM_OTP_CODE` in `packages/ports/src/auth.simulator.ts`),
  then create a passkey on the reviewer's own device. If staging does not behave that way, the notes cannot be written yet. T-0059
  (native passkeys) must be done first; a build without it cannot sign in on a device.
- Staging data is not real; the notes say so. Staging must be up for the whole review window (a stable HTTPS URL, rollout plan 1.4).

**Review notes (plain text for the "Notes for review" and Play "App access" fields; H owns and edits):**

> Zuz is a membership app for [one sentence from the listing]. This build is connected to our test environment, so all data is
> sample data and no real money moves. To sign in: choose Create account, enter any phone number, and enter the one-time code
> [code, once verified] when asked; then create a passkey when prompted. The money features (adding money, sending, cards) are not
> enabled in this release; they will appear in the app only when we turn them on for all members. Account deletion is in
> Settings, Close account. Support: [support address, once decided]. Contact for questions: [name, phone, e-mail].

Rejections are logged one line each in `docs/ops/store-review-log.md` (rollout plan 4.3).

## 9. Verify before the first submission

- Current App Store Review Guidelines and Play policy on: financial apps and money transmission declarations, hidden or dormant
  features, minimum functionality, in-app account deletion, review accounts, and login credentials for reviewers.
- Current Apple privacy manifest and required-reason API list; the report Xcode or EAS produces for the first real build.
- The AASA and assetlinks files at `https://zuzime.com/.well-known/` as the stores fetch them (HTTPS, no redirect, correct content
  type), with the real Team ID and fingerprint; then on a real iPhone and a real Android phone: a passkey ceremony and a `/r#token`
  link opening the app (T-0059).
- The staging API host in `eas.json`; the EAS CLI version pinned in `mobile-build.yml` (`EAS_CLI_VERSION`) against what EAS requires.
- That `EXPO_TOKEN` exists on both environments and `mobile-prod` has required reviewers.
- Account deletion truly deletes or anonymises (rollout plan 3.2).
- One `eas build` per platform for the `review` profile, installed on a real device, before the cohort sees anything.

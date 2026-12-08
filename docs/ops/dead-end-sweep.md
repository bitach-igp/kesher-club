# Dead-end sweep, phase 1 screens and copy (T-1268)

Date: 2026-12-08. Method: **read from the source on `origin/main` (after T-1260, T-1266, T-1267); nothing was rendered and no device was used.** The device pass (rollout plan 2.3) and the native Hebrew review stay with the owner.

A dead end is a button, link or line of copy that leads nowhere, names a feature that is off, shows a raw key, or promises something later. "Phase 1's flags" means the section 2 posture of the rollout plan: no-money screens on; money, eSIM, insurance, concierge, Stripe billing and the assistant surface off (`status.capabilities` not `ok`, features false).

Verdicts: `ok`, `fixed here` (T-1268), `fixed in T-1260`, `fixed in T-1266`, `fixed in T-1267`, `new card needed`.

## Screens

| Route | File | Buttons and links | What each reaches with phase 1's flags | Verdict |
|---|---|---|---|---|
| `/` | `app/index.tsx` | Redirect only | Sign-in when signed out, otherwise Intent (first time) or Home | ok |
| `/sign-in` (also sign-up, verify, recovery, enrol) | `app/(auth)/sign-in.tsx` | Passkey, phone and send code, "can't use passkey", resend, submit, switch to sign-up, referral code field | Each stays inside the sign-in flow or ends at Consent / Intent / Home; referral code is attribution only | ok |
| `/consent` | `app/(auth)/consent.tsx` | Per-document expand and accept, open on the web, Continue, Sign out | Continue goes on to the profile or Intent step; web links open the legal pages on zuzime.com | ok |
| `/profile` (onboarding) | `app/(auth)/profile.tsx` | Category choices, connection, programme, Save, Continue without | Save and "Continue without" both go on; "unavailable" state shows a notice and Continue, not a blank | ok |
| `/intent` | `app/intent.tsx` | One button per choice, Skip | Choices whose capability is off are hidden (T-1113); with none, `intent-none` shows and Skip goes Home | ok |
| `/(tabs)/home` | `app/(tabs)/home.tsx` | Incident banner (text only), identity banner, frozen-card banner, assistant proposals banner, hero actions, purses, quick actions, recent activity | Hero and quick actions show only for capabilities that are `ok`; banners show only when their condition holds | ok |
| Home settings: Receive in | `home-receive-in` to `/settings/currency` | Row | Currency screen | ok |
| Home settings: Appearance | `home-appearance` to `/settings/appearance` | Row | Appearance screen | ok |
| Home settings: Your name | `home-your-name` to `/settings/name` | Row | Name screen | ok |
| Home settings: Profile | `home-profile` to `/settings/profile` | Row, shown only when the profile read answers | Profile settings | ok |
| Home settings: Referral | `home-referral` to `/settings/referral` | Row, shown only when `referral.mine` answers | Referral screen | ok |
| Home settings: Legal | `home-legal` to `/settings/legal` | Row | Legal screen | ok |
| Home settings: Close account | `home-close` to `/settings/close` | Row (T-1260) | Close account screen | fixed in T-1260 |
| Home funder card | `home-family`, `home-funder-entry` | Rows, shown only when `billing.stripe` is on | Hidden in phase 1 | ok |
| Tab bar | `app/_layout.tsx`, `src/navigation.ts` | Home, Help always; Card, Pay, Club only when something behind them is on | A deep link to a hidden tab goes Home | fixed in T-1266 |
| `/club` | `app/club/index.tsx` | One tile per add-on, entitlement rows | Before: every add-on showed, off ones with a "Coming soon" badge and still opened; entitlement rows printed the raw key. Now: only add-ons whose flag is on appear, entitlement rows use copy per known key (unknown keys are dropped), `open` of an off kind does nothing, and with nothing to show the screen shows an empty state. The tab itself is hidden in phase 1 (T-1266) | fixed here |
| `/club/esim` | `app/club/esim.tsx` | Plans, retry | Reached only with `esim.airalo` on. Its empty-state copy no longer says "come back soon" | fixed here |
| `/club/esim/install`, `/club/esim/usage` | `app/club/esim/*.tsx` | Install, usage | Reached only from an eSIM order; the "Your plan ends soon" title no longer says "soon" | fixed here |
| `/settings/profile` | `app/settings/profile.tsx` | Same form as onboarding, Save | Saves and returns | ok |
| `/settings/referral` | `app/settings/referral.tsx` | Make code, Share, Rotate (confirm yes / no), counts | Make creates the code; Share opens the system share sheet; "unavailable" shows a notice | ok |
| `/settings/legal` | `app/settings/legal.tsx` | Per-document expand, open on the web, accept again | Each document row opens its body or its web page; a pending item shows its own row | ok |
| `/settings/appearance` | `app/settings/appearance.tsx` | Light, dark, system | Applies and shows a notice | ok |
| `/settings/name` | `app/settings/name.tsx` | First and last name, Save | Saves, shows a notice | ok |
| `/settings/currency` | `app/settings/currency.tsx` | Receive-in currency options | Saves, shows a notice | ok |
| `/settings/close` | `app/settings/close.tsx` | Check, refund, confirm, step-up | Blocked state names what is blocking; closed state ends the session (T-1260) | fixed in T-1260 |
| `/pay/request-link` | `app/pay/request-link.tsx` | Amount, currency, note, Create, Again, Cancel link | Reached from the intent choice and the Pay tab when request links are on; "unavailable" shows a notice | ok |
| `/invite` and `/join` | `app/(auth)/invite.tsx`, `join.tsx` | Accept, sign in | Invite goes to sign-in or accepts; Join shows `screen-join-off` when funding is off, with no action | ok |
| `/help` | `app/help/index.tsx` | Call, WhatsApp, e-mail, FAQ, Emergency | Only the contacts that exist; no chat row; no Emergency without a number | fixed in T-1267 |
| `/help/emergency` | `app/help/emergency.tsx` | Call, call anyway, share location, notify funder | Reached only when an emergency number is set; "unavailable" otherwise | fixed in T-1267 |

## Copy

`apps/mobile/src/i18n.dead-ends.test.ts` fails the build on "coming soon", "soon", "בקרוב", "TODO", "TBD", lorem, "placeholder", "example." and "Kesher" in either locale. It found five values; all are reworded here: `hub.addon.off` (removed, with the unused `hub.addon.waitlist` and `hub.empty`), `esim.empty.body`, `usage.expiring.title`, `kyc.pending.body`, and `hub.subtitle` (no "plan" while membership billing is waived, ADR-019). The new Hebrew is unreviewed.

## Found, not fixed here

| What | Where | Verdict |
|---|---|---|
| "Paying for a membership is not available yet." is a mild promise (`funder.off`), and `funder.invite.state.accepted`, `family.*`, `billing.*` talk about memberships while billing is waived | `apps/mobile/src/i18n.ts`, funder screens (all behind `billing.stripe`, hidden in phase 1) | new card needed |
| "Club" is the tab name and appears in `tabs.club`, `hub.title`, "Club rate", "Club purchase". The guard test does not ban it until the owner decides whether it is a product term to keep beside Zuz or a leftover placeholder | `apps/mobile/src/i18n.ts` | owner question (in the PR) |
| The eSIM screen has an empty state but no retry action there (the error state has one) | `app/club/esim.tsx` (not a T-1268 file; screen is dark in phase 1) | new card needed |
| Not walked: card, wallet, fund, convert, pay (send, split, inbox, QR), funder and assistant screens. They are off in phase 1 or gated by money flags and belong to the sweep of the card that turns them on | `app/card`, `app/wallet`, `app/fund`, `app/convert`, `app/pay`, `app/funder`, `app/settings/assistants` | new card needed (when each flag is approved) |

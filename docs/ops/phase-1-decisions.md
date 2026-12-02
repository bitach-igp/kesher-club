# Phase 1: what needs a decision, what is assumed, what can be built now

Written 2026-11-30 after cards T-1101 to T-1105, T-1109, T-1110 and T-1113 were built and merged (all behind flags that are off in production). Source: the founder's phase 1 notes, `docs/ops/phase-1-gap-analysis.md`, the decision lists in those PRs. Nothing here is legal advice and nothing was checked with a bank, Crowded or counsel.

## A. Only you, counsel or a partner can decide (not assumable)

| # | Decision | Why it cannot be assumed | What it blocks | What I do meanwhile |
|---|---|---|---|---|
| 1 | The product name (the rabbi's answer on "Zuzim"; ZuZ and Zuz appear in the notes and in T-0747) | The name goes into bundle ids, domains, store text and copy; once published it cannot change | T-0058 (bundle id, package name, domain), T-0059, T-0747 and every placeholder in the web site | Use no product name anywhere; placeholders stay |
| 2 | T-1106: the organization in the middle, donation classification, receipts (US and Israel), the fallback for a person who fits no category, the amount threshold for recipient context | Tax and charity law in two countries; ADR-018 says counsel must first answer what a nonprofit sub-account may hold (T-0758, T-0759) | T-1107 (ledger chain), T-1108 (receipts), turning on `phase1.recipientContext` | Every send stays an ordinary transfer; no donation wording anywhere |
| 3 | T-1112: evidence by category (IDF ID, enrolment or program letter), minors, Israeli ID types, who reviews, who stores documents, which KYC provider | Compliance and partner rules; Crowded banks entities only and has not said what an Israeli resident may use | The empty evidence list in T-1103 (no decision can be recorded until it is filled), real onboarding, `phase1.qualification` | Evidence list stays empty; flag stays off |
| 4 | T-1114: what ships in phase 1 and the launch gates (wallet, card, eSIM, insurance; bank approval; Crowded ILS timing; first cohort size) | Product and bank approvals | Every money flag turn-on | The launch checklist in the gap analysis is the draft |
| 5 | T-1115: put the 16 new questions to Crowded and record the answers | A person must contact Crowded; an agent session must not | T-1106(c), T-1107, T-1108, T-1112(e) | Questions are written and waiting |
| 6 | ADR-018 ratification (Crowded as the member funding rail, no Stripe) and the cards waiting on it: T-0041 (Stripe and notification adapters by config), T-0043 (production boots on simulators only for flags-off ports), T-0066 (consent gate flag) | The ADR is "Proposed, owner to ratify"; the billing flags still default on while the ADR drops Stripe | The production binding for funding, billing without Stripe | Nothing money-moving is wired to production |
| 7 | Security and ops decisions raised in the SSO review: T-0072 (decided: the first Kesher admin lives only in the identity provider; no legal draft state), T-1118 (production wiring of `orgIdp.orgs` and `staffAlertEmail`), T-1125 (purge or TTL for SSO marker rows), T-1126 (link-flow hardening) | Security posture and operations | The staff SSO flag | Not touched |

## B. Assumed: I proceed on these defaults (all already built, reversible, none moves money)

| # | Assumption | Card | To reverse |
|---|---|---|---|
| 1 | Phase 1 launches with **no payment to ambassadors**: referral codes are attribution only. Any pay, tier or share of fees is decided in T-1111 with counsel before it is built | T-1110, T-1111 | A new card; nothing to undo |
| 2 | One referral code per active member, no separate ambassador role; admin read open to any staff role | T-1110 | Role check and a card |
| 3 | A sender learning that an invited number is already a member is acceptable (no new probe beyond the existing resolve route; capped at 10 invites a day) | T-1104 | Add an accept step on the invitee's side |
| 4 | Keep the public request-link preview (first name, last initial and amount to the link holder). Drop it if the edge or load balancer cannot stop logging the preview path | T-1109 | Drop the route; the page falls back to generic text |
| 5 | A capability that is off hides its choice on the "What do you want to do today?" screen; the seen flag is per device | T-1113 | Small UI change |
| 6 | A failed profile save never blocks sign-up ("Continue without it"); a field-level refusal does not offer a skip | T-1102 | Small UI change |
| 7 | Recipient context is written right after the transfer is created, not in the transfer's own transaction; agent intents and paid payment requests carry no context | T-1105 | Pass the context into `TransferService.create` (a card) |
| 8 | Qualification: `compliance` is the only role for queue and decision; the reviewer sees the free-text Israel connection (compliance-only); a member cannot reopen `rejected` or `verified`; six reason codes | T-1103 | Role, grant and UI changes |
| 9 | New flags are owned by Kathleen (as the existing ones), off in production and not money flags | all | Edit `config/flags.json` |
| 10 | The admin pages (`/referrals`, `/qualification`) get a navigation entry | T-1110, T-1103 | Remove the entry |

If you disagree with any row, say which; each is a small change.

## C. Buildable now without any decision (new cards, in this order)

These are the "before the flag goes on" items recorded in the merged PRs, minus anything that needs A:
- **T-1135** Anti-abuse and expiry sweeps for invites and request links: a cross-sender cap per phone, an opt-out list honoured before any text, and worker sweeps that expire old invites and links (sealed phones cleared).
- **T-1136** Wire the mobile client for request links and invites (`apps/mobile/src/api.ts`, the deep-link entry, the invite button).
- **T-1137** Referral follow-ups: code rotation and revocation, a "My referral code" screen, admin list pagination aggregated after the page is chosen.
- **T-1138** The profile step for members with a restored session (a home-level check for an unset profile).
- **T-1139** Admin navigation entries for `/referrals` and `/qualification`.

Not buildable yet (waits on A): T-1107, T-1108, T-0058, T-0059, T-0060 (human-gated), anything that turns a flag on.

## Not verified anywhere
Nothing was rendered on a device; all Hebrew copy is unreviewed; no vendor sandbox was used.

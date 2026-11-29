-- T-1110 referral codes and attribution (enabling)
-- No REQ row yet: phase 1 gap analysis, docs/ops/phase-1-gap-analysis.md. Attribution only: no amount, tier or payout is stored.
-- identity.referral_code: one short code per member (party_id is the key, so a second code for the same member is refused by the
-- database). `code` is 8 characters from the 32-symbol alphabet without look-alikes (A to Z without I and O, 2 to 9), upper case, and
-- unique. The app draws it from a CSPRNG; nothing derives it from an id.
-- identity.referral_attribution: which code credited a new member, written once and never changed (club_app gets select and insert
-- only). The unique index on referred_party_id is what makes the first attribution stand when a second one arrives, even at the same
-- instant. A member cannot be credited to themselves. Both tables are new, so there is nothing to scan and no NOT VALID is needed.
create table identity.referral_code (
  party_id    uuid primary key,
  code        text not null check (code ~ '^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$'),
  created_at  timestamptz not null
);

create unique index referral_code_code_idx on identity.referral_code (code);

create table identity.referral_attribution (
  id                   uuid primary key,
  referred_party_id    uuid not null,
  ambassador_party_id  uuid not null,
  recorded_at          timestamptz not null,
  check (referred_party_id <> ambassador_party_id)
);

create unique index referral_attribution_referred_idx on identity.referral_attribution (referred_party_id);
create index referral_attribution_ambassador_idx on identity.referral_attribution (ambassador_party_id);

grant select, insert on identity.referral_code to club_app;
grant select, insert on identity.referral_attribution to club_app;

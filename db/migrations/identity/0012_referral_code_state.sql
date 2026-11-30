-- T-1137 referral code rotation and revocation (enabling)
-- No REQ row yet: phase 1 decision register, docs/ops/phase-1-decisions.md section C. Attribution only: nothing is paid or promised.
-- 0010 made party_id the primary key of identity.referral_code, so a member could never hold a second code. That key goes, and
-- the rule becomes "one ACTIVE code per member" without ever updating or deleting a code row (club_app has no update or delete):
--   * referral_code gains `generation` (the member's own 1, 2, 3 ...; every existing row is generation 1) and `replaces_generation`
--     (null for generation 1, otherwise the generation before). The unique index on (party_id, generation) is the member's key.
--   * identity.referral_code_state is the insert-only history: one row says "this member's generation N was revoked at ...". A code
--     is active while no such row names it. Rows are only ever added; club_app gets select and insert only.
--   * A generation after the first must name the revoked generation it replaces: a foreign key from (party_id, replaces_generation)
--     to the state row. With one state row per generation (unique), a check that generation = replaces_generation + 1 and the unique
--     (party_id, generation), a member can never hold two active codes, and a revoked code stays on record for ever.
-- Attributions are untouched: identity.referral_attribution names the ambassador, not the code, so every sign-up already made still
-- counts for its member. Dropping the key keeps party_id NOT NULL (Postgres leaves the column's not-null in place), and a test pins it.
-- The two squawk-ignore lines are the point of the migration (the old key goes) and a plain unique index on a table that is behind
-- growth.referral, off in production, so it holds no live rows to block.
-- The existing rows all satisfy the new checks (generation 1, nothing replaced) and the new foreign key (a null never references),
-- so those constraints are added NOT VALID and take no scan.
-- squawk-ignore ban-drop-constraint
alter table identity.referral_code drop constraint referral_code_pkey;
alter table identity.referral_code add column generation integer not null default 1;
alter table identity.referral_code add column replaces_generation integer;
alter table identity.referral_code add constraint referral_code_generation_check check (
  generation >= 1 and ((generation = 1 and replaces_generation is null) or (generation > 1 and replaces_generation is not null and replaces_generation = generation - 1))
) not valid;
-- squawk-ignore require-concurrent-index-creation
create unique index referral_code_party_generation_idx on identity.referral_code (party_id, generation);

create table identity.referral_code_state (
  id          uuid primary key,
  party_id    uuid not null,
  generation  integer not null,
  revoked_at  timestamptz not null,
  foreign key (party_id, generation) references identity.referral_code (party_id, generation)
);

-- One revocation per member's generation; it also serves the foreign key above and the rotation limit reads max(revoked_at) by member.
create unique index referral_code_state_party_generation_idx on identity.referral_code_state (party_id, generation);
create index referral_code_state_party_revoked_idx on identity.referral_code_state (party_id, revoked_at desc);

alter table identity.referral_code add constraint referral_code_replaces_fkey
  foreign key (party_id, replaces_generation) references identity.referral_code_state (party_id, generation) not valid;

grant select, insert on identity.referral_code_state to club_app;

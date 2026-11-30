-- T-1103 staff review of a recipient's qualification (enabling)
-- No REQ row yet: phase 1 gap analysis, docs/ops/phase-1-gap-analysis.md. Behind phase1.qualification; it gates no money (T-1107).
-- identity.qualification is the member's current standing, one row per member. identity.qualification_history is the trail:
-- one row per request and per decision, never updated or deleted (club_app gets select and insert only). `status` and
-- `reason_code` are closed sets held by checks (both tables are new, so there is nothing to scan and no NOT VALID is needed).
-- `basis` is the kind of evidence the owner approves in T-1112: the list lives in code and ships empty, so the column only
-- holds a short lower-case token, never a closed enum that a migration would have to chase. `evidence_ref` is an opaque pointer
-- (letters, digits and . _ : - only, 8 to 64 characters, never a run of 7 digits and never more than 6 digits in all, so an ID number cannot be typed into it, hyphen-split or not); it is
-- never document contents. `note` is the reviewer's own text for a rejected or needs_more decision: untrusted, sealed by the
-- app's PII cipher (bytea), kept only in the history, never shown to the member. Nothing here reaches a vendor.
create table identity.qualification (
  party_id           uuid primary key,
  status             text not null check (status in ('pending', 'verified', 'rejected', 'needs_more')),
  basis              text check (basis ~ '^[a-z0-9_]{1,40}$'),
  evidence_ref       text check (evidence_ref ~ '^[A-Za-z0-9._:-]{8,64}$' and evidence_ref !~ '[0-9]{7,}' and length(regexp_replace(evidence_ref, '[^0-9]', '', 'g')) <= 6),
  reason_code        text check (reason_code in ('evidence_missing', 'evidence_unclear', 'evidence_expired', 'details_mismatch', 'not_eligible', 'other')),
  reviewer_party_id  uuid,
  requested_at       timestamptz not null,
  decided_at         timestamptz,
  updated_at         timestamptz not null,
  check (requested_at <= updated_at),
  check (
    (status = 'pending' and reviewer_party_id is null and reason_code is null and basis is null and evidence_ref is null and decided_at is null)
    or (status = 'verified' and reviewer_party_id is not null and reason_code is null and basis is not null and evidence_ref is not null and decided_at is not null)
    or (status in ('rejected', 'needs_more') and reviewer_party_id is not null and reason_code is not null and decided_at is not null)
  )
);

-- The pending queue reads status = 'pending' newest first by requested_at, with party_id as the tie-break.
create index qualification_pending_idx on identity.qualification (requested_at desc, party_id desc) where status = 'pending';

create table identity.qualification_history (
  id                 uuid primary key,
  party_id           uuid not null,
  revision           integer not null check (revision >= 1),
  status             text not null check (status in ('pending', 'verified', 'rejected', 'needs_more')),
  basis              text check (basis ~ '^[a-z0-9_]{1,40}$'),
  evidence_ref       text check (evidence_ref ~ '^[A-Za-z0-9._:-]{8,64}$' and evidence_ref !~ '[0-9]{7,}' and length(regexp_replace(evidence_ref, '[^0-9]', '', 'g')) <= 6),
  reason_code        text check (reason_code in ('evidence_missing', 'evidence_unclear', 'evidence_expired', 'details_mismatch', 'not_eligible', 'other')),
  note               bytea,
  reviewer_party_id  uuid,
  recorded_at        timestamptz not null,
  check (
    (status = 'pending' and reviewer_party_id is null and reason_code is null and note is null)
    or (status = 'verified' and reviewer_party_id is not null and reason_code is null and basis is not null and evidence_ref is not null)
    or (status in ('rejected', 'needs_more') and reviewer_party_id is not null and reason_code is not null and note is not null)
  )
);

-- `revision` is the member's own 1, 2, 3 ... : the app takes a per-member advisory lock, then writes max + 1, and the unique
-- index refuses a duplicate even if that ever failed. Readers order by it, never by time or id (uuidv7 ids tie within a millisecond).
create unique index qualification_history_revision_idx on identity.qualification_history (party_id, revision);

-- club_app may change only the columns the service really writes (a decision, or a member's resubmit after needs_more). party_id, the
-- key, can never be updated; every column the service writes is listed, so a new column is read-only until a migration grants it.
grant select, insert on identity.qualification to club_app;
grant update (status, basis, evidence_ref, reason_code, reviewer_party_id, requested_at, decided_at, updated_at) on identity.qualification to club_app;
grant select, insert on identity.qualification_history to club_app;

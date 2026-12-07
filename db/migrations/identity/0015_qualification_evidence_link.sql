-- T-1218 a verified qualification decision names an uploaded evidence document (REQ-ADM-001)
-- Owner decision O5 (2026-12-07): T-1103's opaque `evidence_ref` pointer gives way to a stored copy (T-1216, identity.qualification_evidence).
-- `evidence_document_id` is the `document_id` of a copy the member uploaded; the app checks it is THAT member's, at the CURRENT pending revision
-- (a foreign key cannot say that), and only while phase1.qualificationEvidence is on. `evidence_ref` stays, now optional beside it.
-- Existing tables with rows, so every new constraint goes on NOT VALID: no existing row has a document id, so each one already holds.
-- The foreign key is NOT VALID too (Squawk: it would scan and lock the table); it is enforced for every new row.
-- T-1103's check named a verified row's `evidence_ref` as required; it is recreated without that part (a verified row needs either pointer,
-- see the first new check). The unnamed checks got Postgres's own names: identity.qualification_check1 and identity.qualification_history_check.
alter table identity.qualification add column evidence_document_id text;
alter table identity.qualification_history add column evidence_document_id text;

alter table identity.qualification add constraint qualification_evidence_document_fk foreign key (evidence_document_id) references identity.qualification_evidence (document_id) not valid;
alter table identity.qualification_history add constraint qualification_history_evidence_document_fk foreign key (evidence_document_id) references identity.qualification_evidence (document_id) not valid;

alter table identity.qualification add constraint qualification_verified_has_evidence check (status <> 'verified' or evidence_ref is not null or evidence_document_id is not null) not valid;
alter table identity.qualification add constraint qualification_document_only_verified check (evidence_document_id is null or status = 'verified') not valid;
alter table identity.qualification_history add constraint qualification_history_verified_has_evidence check (status <> 'verified' or evidence_ref is not null or evidence_document_id is not null) not valid;
alter table identity.qualification_history add constraint qualification_history_document_only_verified check (evidence_document_id is null or status = 'verified') not valid;

-- The two squawk-ignore lines below are the point of the migration: each old status check is replaced in the same migration by a
-- `_status_shape` check that differs only in no longer requiring `evidence_ref` on a verified row, plus `_verified_has_evidence` (either pointer).
-- squawk-ignore ban-drop-constraint
alter table identity.qualification drop constraint qualification_check1;
alter table identity.qualification add constraint qualification_status_shape check (
  (status = 'pending' and reviewer_party_id is null and reason_code is null and basis is null and evidence_ref is null and decided_at is null)
  or (status = 'verified' and reviewer_party_id is not null and reason_code is null and basis is not null and decided_at is not null)
  or (status in ('rejected', 'needs_more') and reviewer_party_id is not null and reason_code is not null and decided_at is not null)
) not valid;

-- squawk-ignore ban-drop-constraint
alter table identity.qualification_history drop constraint qualification_history_check;
alter table identity.qualification_history add constraint qualification_history_status_shape check (
  (status = 'pending' and reviewer_party_id is null and reason_code is null and note is null)
  or (status = 'verified' and reviewer_party_id is not null and reason_code is null and basis is not null)
  or (status in ('rejected', 'needs_more') and reviewer_party_id is not null and reason_code is not null and note is not null)
) not valid;

-- The current row's document id is written by a decision (and cleared when needs_more goes back to pending): add it to the column grant.
-- The history stays insert-only (no update grant at all).
grant update (evidence_document_id) on identity.qualification to club_app;

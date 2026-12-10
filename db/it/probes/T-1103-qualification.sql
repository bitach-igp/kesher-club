-- Source: handoff/done/T-1103-qualification.md (steps 7 to 29 and 34 to 38). Migration identity/0011 (the two auto-named status checks
-- qualification_check1 and qualification_history_check it recorded were replaced by T-1218's identity/0015 with qualification_status_shape and
-- qualification_history_status_shape, and a verified row without a pointer now trips qualification_verified_has_evidence; the 'approved' status
-- trips the 0011 column check qualification_status_check, which Postgres tests first by name; the expectations below name what the schema does today): identity.qualification (one current row per
-- member; club_app updates every column but party_id) and the insert-only identity.qualification_history with the status checks, the
-- evidence pointer shape and unique (party_id, revision). The two races of steps 30 to 33 need two live sessions and are not ported here
-- (the runner's SQL fixtures are one transaction); steps 6 (migration count) are T-0091's.
-- case: the status checks, the evidence pointer shape and the history checks refuse what the handoff recorded
-- expect: rows [["read committed"]]
select current_setting('default_transaction_isolation');
-- role: club_app
-- expect: ok 1
insert into identity.qualification (party_id, status, requested_at, updated_at) values ('00000000-0000-7000-8000-000000113001', 'pending', now(), now());
-- expect: ok 1
insert into identity.qualification_history (id, party_id, revision, status, recorded_at) values ('00000000-0000-7000-8000-000000113101', '00000000-0000-7000-8000-000000113001', 1, 'pending', now());
-- expect: error 23514 constraint=qualification_status_check
insert into identity.qualification (party_id, status, requested_at, updated_at) values ('00000000-0000-7000-8000-000000113002', 'approved', now(), now());
-- expect: error 23514 constraint=qualification_status_shape
insert into identity.qualification (party_id, status, reviewer_party_id, requested_at, updated_at) values ('00000000-0000-7000-8000-000000113002', 'pending', '00000000-0000-7000-8000-000000113900', now(), now());
-- expect: error 23514 constraint=qualification_verified_has_evidence
insert into identity.qualification (party_id, status, basis, reviewer_party_id, requested_at, decided_at, updated_at) values ('00000000-0000-7000-8000-000000113002', 'verified', 'test_basis', '00000000-0000-7000-8000-000000113900', now(), now(), now());
-- expect: error 23514 constraint=qualification_evidence_ref_check
insert into identity.qualification (party_id, status, basis, evidence_ref, reviewer_party_id, requested_at, decided_at, updated_at) values ('00000000-0000-7000-8000-000000113002', 'verified', 'test_basis', '1234567890', '00000000-0000-7000-8000-000000113900', now(), now(), now());
-- expect: error 23514 constraint=qualification_evidence_ref_check
insert into identity.qualification (party_id, status, basis, evidence_ref, reviewer_party_id, requested_at, decided_at, updated_at) values ('00000000-0000-7000-8000-000000113002', 'verified', 'test_basis', 'short', '00000000-0000-7000-8000-000000113900', now(), now(), now());
-- expect: error 23514 constraint=qualification_status_shape
insert into identity.qualification (party_id, status, reviewer_party_id, requested_at, decided_at, updated_at) values ('00000000-0000-7000-8000-000000113002', 'rejected', '00000000-0000-7000-8000-000000113900', now(), now(), now());
-- expect: error 23514 constraint=qualification_history_status_shape
insert into identity.qualification_history (id, party_id, revision, status, reason_code, reviewer_party_id, recorded_at) values ('00000000-0000-7000-8000-000000113102', '00000000-0000-7000-8000-000000113001', 2, 'rejected', 'other', '00000000-0000-7000-8000-000000113900', now());
-- expect: error 23514 constraint=qualification_history_reason_code_check
insert into identity.qualification_history (id, party_id, revision, status, reason_code, note, reviewer_party_id, recorded_at) values ('00000000-0000-7000-8000-000000113103', '00000000-0000-7000-8000-000000113001', 2, 'rejected', 'because', decode('01', 'hex'), '00000000-0000-7000-8000-000000113900', now());
-- expect: ok 1
insert into identity.qualification_history (id, party_id, revision, status, reason_code, note, reviewer_party_id, recorded_at) values ('00000000-0000-7000-8000-000000113104', '00000000-0000-7000-8000-000000113001', 2, 'rejected', 'other', decode('01', 'hex'), '00000000-0000-7000-8000-000000113900', now());
-- expect: error 23505 constraint=qualification_history_revision_idx
insert into identity.qualification_history (id, party_id, revision, status, reason_code, note, reviewer_party_id, recorded_at) values ('00000000-0000-7000-8000-000000113105', '00000000-0000-7000-8000-000000113001', 2, 'needs_more', 'evidence_unclear', decode('02', 'hex'), '00000000-0000-7000-8000-000000113900', now());
-- expect: error 23514 constraint=qualification_history_revision_check
insert into identity.qualification_history (id, party_id, revision, status, recorded_at) values ('00000000-0000-7000-8000-000000113106', '00000000-0000-7000-8000-000000113001', 0, 'pending', now());
-- case: the history is insert-only and the current row cannot be deleted or truncated
-- role: club_app
-- expect: error 42501
update identity.qualification_history set status = 'verified' where party_id = '00000000-0000-7000-8000-000000113001';
-- expect: error 42501
delete from identity.qualification_history where party_id = '00000000-0000-7000-8000-000000113001';
-- expect: error 42501
truncate identity.qualification_history;
-- expect: error 42501
delete from identity.qualification where party_id = '00000000-0000-7000-8000-000000113001';
-- expect: error 42501
truncate identity.qualification;
-- case: a decision, a resubmit, the newest-first pending list, and the columns club_app may not or may rewrite
-- role: club_app
-- expect: ok 1
insert into identity.qualification (party_id, status, requested_at, updated_at) values ('00000000-0000-7000-8000-000000113001', 'pending', now(), now());
-- expect: ok 1
update identity.qualification set status = 'rejected', reason_code = 'other', reviewer_party_id = '00000000-0000-7000-8000-000000113900', decided_at = now() where party_id = '00000000-0000-7000-8000-000000113001';
-- expect: rows [["read committed"]]
select current_setting('transaction_isolation');
-- expect: ok 1
insert into identity.qualification (party_id, status, requested_at, updated_at) values ('00000000-0000-7000-8000-000000113001', 'pending', now(), now()) on conflict (party_id) do update set status = 'pending', basis = null, evidence_ref = null, reason_code = null, reviewer_party_id = null, requested_at = excluded.requested_at, decided_at = null, updated_at = excluded.updated_at;
-- expect: ok 1
insert into identity.qualification (party_id, status, requested_at, updated_at) values ('00000000-0000-7000-8000-000000113003', 'pending', now(), now());
-- now() is one value in this transaction, so the tie on requested_at is broken by party_id desc
-- expect: rows [["00000000-0000-7000-8000-000000113003"],["00000000-0000-7000-8000-000000113001"]]
select party_id::text from identity.qualification where status = 'pending' and party_id in ('00000000-0000-7000-8000-000000113001', '00000000-0000-7000-8000-000000113003') order by requested_at desc, party_id desc limit 5;
-- expect: error 42501
update identity.qualification set party_id = '00000000-0000-7000-8000-000000113777' where party_id = '00000000-0000-7000-8000-000000113001';
-- expect: error 23514 constraint=qualification_check
update identity.qualification set updated_at = requested_at - interval '1 hour' where party_id = '00000000-0000-7000-8000-000000113001';
-- expect: error 23514 constraint=qualification_evidence_ref_check
insert into identity.qualification (party_id, status, basis, evidence_ref, reviewer_party_id, requested_at, decided_at, updated_at) values ('00000000-0000-7000-8000-000000113005', 'verified', 'test_basis', 'ref-123-45-6789', '00000000-0000-7000-8000-000000113900', now(), now(), now());
-- expect: ok 1
update identity.qualification set requested_at = now(), updated_at = now() where party_id = '00000000-0000-7000-8000-000000113001';

-- Source: handoff/done/T-0065-approval-kind.md (steps 8 to 10). Migration ledger/0029 widened ops.approval_request.kind.
-- case: club_app inserts a legal_publish approval request and cannot insert an unknown kind
-- role: club_app
-- expect: ok 1
insert into ops.approval_request (id, kind, subject, required, scope, requested_by, status, expires_at) values ('0192f3a4-0000-7000-8000-0000000000a1', 'legal_publish', 'legal_publish:terms:handoff-check', 2, 'platform', '0192f3a4-0000-7000-8000-0000000000b1', 'awaiting_second_approval', now() + interval '7 days');
-- expect: rows [["legal_publish","awaiting_second_approval"]]
select kind::text, status::text from ops.approval_request where id = '0192f3a4-0000-7000-8000-0000000000a1';
-- expect: error 23514 constraint=approval_request_kind_check
insert into ops.approval_request (id, kind, subject, required, scope, requested_by, status, expires_at) values ('0192f3a4-0000-7000-8000-0000000000a2', 'not_a_kind', 'bogus', 2, 'platform', '0192f3a4-0000-7000-8000-0000000000b1', 'awaiting_second_approval', now() + interval '7 days');

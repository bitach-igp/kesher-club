-- Source: handoff/done/T-0930-case-assignment.md (steps 5 to 7). Migration ledger/0024 added ops.case.assigned_to and assigned_at.
-- case: club_app opens a case and assigns it
-- role: club_app
-- expect: ok 1
insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ('00000000-0000-7000-8000-000000093001', 'balance_break', 't0930-check', 'high', 'open', '{}', now());
-- expect: ok 1
update ops.case set assigned_to = 'ops-admin-a', assigned_at = now(), status = 'investigating' where id = '00000000-0000-7000-8000-000000093001';
-- role: superuser
-- expect: rows [["ops-admin-a","investigating"]]
select assigned_to::text, status::text from ops.case where id = '00000000-0000-7000-8000-000000093001';

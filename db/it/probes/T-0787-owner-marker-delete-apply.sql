-- Source: handoff/done/T-0787-owner-marker-delete-apply.md (steps 7 to 19). Migration ledger/0034: club_app may delete a
-- subaccount_owner marker only (BEFORE DELETE trigger ops.workflow_marker_delete_guard); every other kind is refused, superuser included.
-- case: workflow_marker delete: only a failed-owner marker, update and truncate never granted
-- role: club_app
-- expect: ok 1
insert into ops.workflow_marker (kind, subject_id, value) values ('subaccount_owner:crowded', '00000000-0000-7000-8000-000000078700', 'o:00000000-0000-7000-8000-000000078700:failed');
-- expect: ok 1
delete from ops.workflow_marker where kind = 'subaccount_owner:crowded' and subject_id = '00000000-0000-7000-8000-000000078700';
-- expect: ok 0
delete from ops.workflow_marker where kind = 'subaccount_owner:crowded' and subject_id = '00000000-0000-7000-8000-000000078700';
-- expect: ok 5
insert into ops.workflow_marker (kind, subject_id, seq, value) values ('credit_outcome', '00000000-0000-7000-8000-000000078701', 1, 'credited'), ('membership_lost_key', '00000000-0000-7000-8000-000000078702', 0, 'lost'), ('payout_payee', '00000000-0000-7000-8000-000000078703', 0, 'payee-1'), ('subaccount_purpose:crowded', '00000000-0000-7000-8000-000000078704', 0, 'p:x:0123456789abcdef'), ('subaccount_owner:crowded', '00000000-0000-7000-8000-000000078705', 0, 'o:x:failed');
-- expect: error P0001 message=only a failed-owner marker may be deleted
delete from ops.workflow_marker where kind = 'credit_outcome' and subject_id = '00000000-0000-7000-8000-000000078701';
-- expect: error P0001 message=only a failed-owner marker may be deleted
delete from ops.workflow_marker where kind = 'payout_payee';
-- expect: error P0001 message=only a failed-owner marker may be deleted
delete from ops.workflow_marker;
-- role: superuser
-- expect: error P0001 message=only a failed-owner marker may be deleted
delete from ops.workflow_marker where kind = 'membership_lost_key';
-- role: club_app
-- expect: error 42501
update ops.workflow_marker set value = 'changed' where kind = 'subaccount_owner:crowded';
-- expect: error 42501
truncate ops.workflow_marker;
-- expect: rows [["credit_outcome","00000000-0000-7000-8000-000000078701","1","credited"],["membership_lost_key","00000000-0000-7000-8000-000000078702","0","lost"],["payout_payee","00000000-0000-7000-8000-000000078703","0","payee-1"],["subaccount_owner:crowded","00000000-0000-7000-8000-000000078705","0","o:x:failed"],["subaccount_purpose:crowded","00000000-0000-7000-8000-000000078704","0","p:x:0123456789abcdef"]]
select kind::text, subject_id::text, seq::text, value::text from ops.workflow_marker where subject_id in ('00000000-0000-7000-8000-000000078700','00000000-0000-7000-8000-000000078701','00000000-0000-7000-8000-000000078702','00000000-0000-7000-8000-000000078703','00000000-0000-7000-8000-000000078704','00000000-0000-7000-8000-000000078705') order by kind, subject_id, seq;
-- The documented superuser clean-up path: replication role skips the trigger. Last in the case: it stays set until the rollback.
-- role: superuser
-- expect: ok
set local session_replication_role = replica;
-- expect: ok 1
delete from ops.workflow_marker where kind = 'credit_outcome';
-- expect: rows [["membership_lost_key","00000000-0000-7000-8000-000000078702"],["payout_payee","00000000-0000-7000-8000-000000078703"],["subaccount_owner:crowded","00000000-0000-7000-8000-000000078705"],["subaccount_purpose:crowded","00000000-0000-7000-8000-000000078704"]]
select kind::text, subject_id::text from ops.workflow_marker where subject_id in ('00000000-0000-7000-8000-000000078700','00000000-0000-7000-8000-000000078701','00000000-0000-7000-8000-000000078702','00000000-0000-7000-8000-000000078703','00000000-0000-7000-8000-000000078704','00000000-0000-7000-8000-000000078705') order by kind, subject_id;
-- The delete grant is intentional (ledger/0034, owner-approved in T-0787): the trigger, not a missing grant, is what refuses.
-- role: superuser
-- expect: rows [["true","false","false"]]
select has_table_privilege('club_app', 'ops.workflow_marker', 'delete')::text, has_table_privilege('club_app', 'ops.workflow_marker', 'update')::text, has_table_privilege('club_app', 'ops.workflow_marker', 'truncate')::text;

-- Source: handoff/done/T-0768-workflow-marker-apply-2.md (steps 6 to 13), the revised shape of ledger/0033: non-unique value, nullable
-- claim with unique (kind, claim). The first result (T-0768-workflow-marker-apply.md, unique (kind, value)) is superseded and not ported.
-- case: workflow_marker: primary key, claim uniqueness, seq check, insert-only for club_app
-- role: club_app
-- expect: ok 1
insert into ops.workflow_marker (kind, subject_id, value, claim) values ('membership_lost_key', '00000000-0000-7000-8000-000000076800', 'lost', 'check-key-076800');
-- expect: ok 0
insert into ops.workflow_marker (kind, subject_id, seq, value, claim) values ('membership_lost_key', '00000000-0000-7000-8000-000000076800', 0, 'lost', 'check-key-076801') on conflict do nothing;
-- expect: error 23505 constraint=workflow_marker_kind_claim_key
insert into ops.workflow_marker (kind, subject_id, value, claim) values ('membership_lost_key', '00000000-0000-7000-8000-000000076801', 'lost', 'check-key-076800');
-- expect: ok 3
insert into ops.workflow_marker (kind, subject_id, seq, value) values ('credit_outcome', '00000000-0000-7000-8000-000000076802', 1, 'credited'), ('credit_outcome', '00000000-0000-7000-8000-000000076803', 1, 'credited'), ('credit_outcome', '00000000-0000-7000-8000-000000076802', 2, 'credited');
-- expect: error 23514 constraint=workflow_marker_seq_check
insert into ops.workflow_marker (kind, subject_id, seq, value, claim) values ('credit_began', '00000000-0000-7000-8000-000000076804', -1, 'k', null);
-- expect: rows [["credit_outcome","00000000-0000-7000-8000-000000076802","1","credited",null],["credit_outcome","00000000-0000-7000-8000-000000076802","2","credited",null],["credit_outcome","00000000-0000-7000-8000-000000076803","1","credited",null],["membership_lost_key","00000000-0000-7000-8000-000000076800","0","lost","check-key-076800"]]
select kind::text, subject_id::text, seq::text, value::text, claim::text from ops.workflow_marker where subject_id in ('00000000-0000-7000-8000-000000076800', '00000000-0000-7000-8000-000000076801', '00000000-0000-7000-8000-000000076802', '00000000-0000-7000-8000-000000076803', '00000000-0000-7000-8000-000000076804') order by kind, subject_id, seq;
-- expect: error 42501
update ops.workflow_marker set value = 'changed' where kind = 'membership_lost_key';
-- The handoff expected 42501 (no delete grant). ledger/0034_workflow_marker_delete.sql (T-0787) since grants delete with a guard trigger, so
-- club_app now gets P0001 for a marker kind other than a failed-owner one (T-0787-owner-marker-delete-apply.sql asserts the rest).
-- expect: error P0001 message=only a failed-owner marker may be deleted
delete from ops.workflow_marker;
-- The delete grant is intentional (ledger/0034, owner-approved in T-0787): the trigger, not a missing grant, is what refuses.
-- role: superuser
-- expect: rows [["true","false","false"]]
select has_table_privilege('club_app', 'ops.workflow_marker', 'delete')::text, has_table_privilege('club_app', 'ops.workflow_marker', 'update')::text, has_table_privilege('club_app', 'ops.workflow_marker', 'truncate')::text;

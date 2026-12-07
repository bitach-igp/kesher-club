-- Source: handoff/done/T-1105-send-context.md (steps 8 to 21). Migration ledger/0037: ops.transfer_recipient_context, one row per
-- transfer, club_app select and insert only. The replay race of steps 22 to 25 is in probes.test.mjs.
-- case: transfer_recipient_context: one row per transfer, checks, foreign key, grants
-- role: superuser
-- expect: ok 3
insert into ops.transfer (id, idempotency_key, kind, from_party_id, to_party_id, amount_minor, currency, state, market) values ('00000000-0000-7000-8000-000001105001', 'h1105-a', 'p2p', '00000000-0000-7000-8000-0000011050a1', '00000000-0000-7000-8000-0000011050b1', 100, 'ILS', 'created', 'IL'), ('00000000-0000-7000-8000-000001105002', 'h1105-b', 'p2p', '00000000-0000-7000-8000-0000011050a1', '00000000-0000-7000-8000-0000011050b1', 100, 'ILS', 'created', 'IL'), ('00000000-0000-7000-8000-000001105003', 'h1105-c', 'p2p', '00000000-0000-7000-8000-0000011050a1', '00000000-0000-7000-8000-0000011050b1', 100, 'ILS', 'created', 'IL');
-- role: club_app
-- expect: ok 1
insert into ops.transfer_recipient_context (transfer_id, category, israel_connection, created_at) values ('00000000-0000-7000-8000-000001105001', 'lone_soldier', '\x01', now());
-- expect: error 23505 constraint=transfer_recipient_context_pkey
insert into ops.transfer_recipient_context (transfer_id, category, israel_connection, created_at) values ('00000000-0000-7000-8000-000001105001', 'rabbi', '\x02', now());
-- expect: ok 0
insert into ops.transfer_recipient_context (transfer_id, category, israel_connection, created_at) values ('00000000-0000-7000-8000-000001105001', 'rabbi', '\x02', now()) on conflict (transfer_id) do nothing;
-- expect: error 23514 constraint=transfer_recipient_context_category_check
insert into ops.transfer_recipient_context (transfer_id, category, created_at) values ('00000000-0000-7000-8000-000001105002', 'astronaut', now());
-- expect: error 23503 constraint=transfer_recipient_context_transfer_id_fkey
insert into ops.transfer_recipient_context (transfer_id, category, created_at) values ('00000000-0000-7000-8000-000001105999', 'rabbi', now());
-- expect: error 23514 constraint=transfer_recipient_context_israel_connection_check
insert into ops.transfer_recipient_context (transfer_id, category, israel_connection, created_at) values ('00000000-0000-7000-8000-000001105002', 'rabbi', '\x', now());
-- expect: ok 1
insert into ops.transfer_recipient_context (transfer_id, category, created_at) values ('00000000-0000-7000-8000-000001105002', 'rabbi', now());
-- expect: error 42501
update ops.transfer_recipient_context set category = 'other' where transfer_id = '00000000-0000-7000-8000-000001105001';
-- expect: error 42501
delete from ops.transfer_recipient_context where transfer_id = '00000000-0000-7000-8000-000001105001';
-- expect: error 42501
truncate ops.transfer_recipient_context;
-- expect: rows [["00000000-0000-7000-8000-000001105001","lone_soldier","true"],["00000000-0000-7000-8000-000001105002","rabbi","false"]]
select transfer_id::text, category::text, (israel_connection is not null)::text as has_statement from ops.transfer_recipient_context where transfer_id in ('00000000-0000-7000-8000-000001105001', '00000000-0000-7000-8000-000001105002', '00000000-0000-7000-8000-000001105003') order by transfer_id;
-- role: superuser
-- expect: rows [["club_app","INSERT"],["club_app","SELECT"]]
select grantee::text, privilege_type::text from information_schema.role_table_grants where table_schema = 'ops' and table_name = 'transfer_recipient_context' and grantee = 'club_app' order by privilege_type;

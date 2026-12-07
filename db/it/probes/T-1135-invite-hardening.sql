-- Source: handoff/done/T-1135-invite-hardening.md (steps 7 to 23). Migration ledger/0038: ops.phone_opt_out (insert-only for club_app, one
-- row per phone blind index) and ops.recipient_invite.text_withheld (set at insert only, checked). The races of steps 24 to 41 are in
-- probes.test.mjs.
-- case: phone_opt_out is insert-only, one row per phone; text_withheld is set at insert and never rewritten
-- role: superuser
-- expect: rows [["read committed"]]
select current_setting('default_transaction_isolation');
-- role: club_app
-- expect: ok 1
insert into ops.phone_opt_out (id, phone_index, recorded_by_party_id, recorded_at) values ('00000000-0000-7000-8000-000011350001', decode(repeat('ab', 32), 'hex'), '00000000-0000-7000-8000-000011350099', now());
-- expect: rows [["0001","32"]]
select right(id::text, 4) as id, octet_length(phone_index)::text as index_bytes from ops.phone_opt_out where id = '00000000-0000-7000-8000-000011350001';
-- expect: error 23505 constraint=phone_opt_out_phone_index_key
insert into ops.phone_opt_out (id, phone_index, recorded_by_party_id, recorded_at) values ('00000000-0000-7000-8000-000011350002', decode(repeat('ab', 32), 'hex'), '00000000-0000-7000-8000-000011350099', now());
-- expect: ok 0
insert into ops.phone_opt_out (id, phone_index, recorded_by_party_id, recorded_at) values ('00000000-0000-7000-8000-000011350003', decode(repeat('ab', 32), 'hex'), '00000000-0000-7000-8000-000011350099', now()) on conflict (phone_index) do nothing;
-- expect: error 23514 constraint=phone_opt_out_phone_index_check
insert into ops.phone_opt_out (id, phone_index, recorded_by_party_id, recorded_at) values ('00000000-0000-7000-8000-000011350004', decode('abcd', 'hex'), '00000000-0000-7000-8000-000011350099', now());
-- expect: error 42501
update ops.phone_opt_out set recorded_at = now() where id = '00000000-0000-7000-8000-000011350001';
-- expect: error 42501
update ops.phone_opt_out set phone_index = decode(repeat('00', 32), 'hex') where id = '00000000-0000-7000-8000-000011350001';
-- expect: error 42501
delete from ops.phone_opt_out where id = '00000000-0000-7000-8000-000011350001';
-- expect: error 42501
truncate ops.phone_opt_out;
-- expect: rows [["1"]]
select count(*)::text as opt_outs from ops.phone_opt_out where id = '00000000-0000-7000-8000-000011350001';
-- expect: ok 1
insert into ops.recipient_invite (id, sender_party_id, phone_index, phone_sealed, status, text_withheld, created_at, expires_at, updated_at) values ('00000000-0000-7000-8000-000011350011', '00000000-0000-7000-8000-000011350091', decode(repeat('b1', 32), 'hex'), decode('01', 'hex'), 'open', 'phone_cap', now(), now() + interval '14 days', now());
-- expect: error 23514 constraint=recipient_invite_text_withheld_check
insert into ops.recipient_invite (id, sender_party_id, phone_index, phone_sealed, status, text_withheld, created_at, expires_at, updated_at) values ('00000000-0000-7000-8000-000011350012', '00000000-0000-7000-8000-000011350092', decode(repeat('b2', 32), 'hex'), decode('01', 'hex'), 'open', 'because', now(), now() + interval '14 days', now());
-- expect: error 42501
update ops.recipient_invite set text_withheld = null where id = '00000000-0000-7000-8000-000011350011';
-- expect: ok 1
update ops.recipient_invite set status = 'expired', phone_sealed = null, updated_at = now() where id = '00000000-0000-7000-8000-000011350011';
-- expect: ok 1
select pg_advisory_xact_lock(hashtextextended('invite-phone:' || repeat('c1', 32), 0));
-- expect: rows [["advisory","1"]]
select locktype::text, objsubid::text from pg_locks where locktype = 'advisory' and pid = pg_backend_pid();
-- expect: ok 2
insert into ops.recipient_invite (id, sender_party_id, phone_index, phone_sealed, status, created_at, expires_at, updated_at) values ('00000000-0000-7000-8000-000011355021', '00000000-0000-7000-8000-000011355031', decode(repeat('c1', 32), 'hex'), decode('01', 'hex'), 'open', now(), now() + interval '14 days', now()), ('00000000-0000-7000-8000-000011355022', '00000000-0000-7000-8000-000011355032', decode(repeat('c1', 32), 'hex'), decode('01', 'hex'), 'open', now(), now() + interval '14 days', now());

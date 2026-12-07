-- Source: handoff/done/T-1104-recipient-invite.md (steps 7 to 22). Migration ledger/0035: ops.recipient_invite (column-level update grant,
-- one live invite per sender and phone, checks) and ops.recipient_invite_event (insert-only history, unique per invite and state).
-- The three races of steps 23 to 28 are in probes.test.mjs.
-- case: recipient_invite: constraints, column grants and insert-only history
-- role: superuser
-- expect: rows [["read committed"]]
select current_setting('default_transaction_isolation');
-- role: club_app
-- expect: ok 1
insert into ops.recipient_invite (id, sender_party_id, phone_index, phone_sealed, amount_hint_minor, amount_hint_currency, category, status, created_at, expires_at, updated_at) values ('00000000-0000-7000-8000-000000110401', '00000000-0000-7000-8000-000000110499', decode(repeat('ab', 32), 'hex'), decode('01', 'hex'), 50000, 'ILS', 'soldier', 'open', now(), now() + interval '14 days', now());
-- expect: ok 1
insert into ops.recipient_invite_event (invite_id, from_status, to_status, at) values ('00000000-0000-7000-8000-000000110401', null, 'open', now());
-- expect: error 23505 constraint=recipient_invite_live
insert into ops.recipient_invite (id, sender_party_id, phone_index, phone_sealed, status, created_at, expires_at, updated_at) values ('00000000-0000-7000-8000-000000110402', '00000000-0000-7000-8000-000000110499', decode(repeat('ab', 32), 'hex'), decode('01', 'hex'), 'open', now(), now() + interval '14 days', now());
-- expect: error 23514 constraint=recipient_invite_check
insert into ops.recipient_invite (id, sender_party_id, phone_index, phone_sealed, amount_hint_minor, status, created_at, expires_at, updated_at) values ('00000000-0000-7000-8000-000000110403', '00000000-0000-7000-8000-000000110499', decode(repeat('ac', 32), 'hex'), decode('01', 'hex'), 5, 'open', now(), now() + interval '14 days', now());
-- expect: error 23514 constraint=recipient_invite_category_check
insert into ops.recipient_invite (id, sender_party_id, phone_index, phone_sealed, category, status, created_at, expires_at, updated_at) values ('00000000-0000-7000-8000-000000110404', '00000000-0000-7000-8000-000000110499', decode(repeat('ad', 32), 'hex'), decode('01', 'hex'), 'prince', 'open', now(), now() + interval '14 days', now());
-- expect: error 23514 constraint=recipient_invite_check1
insert into ops.recipient_invite (id, sender_party_id, phone_index, phone_sealed, status, created_at, expires_at, updated_at) values ('00000000-0000-7000-8000-000000110405', '00000000-0000-7000-8000-000000110499', decode(repeat('ae', 32), 'hex'), decode('01', 'hex'), 'claimable', now(), now() + interval '14 days', now());
-- expect: ok 1
update ops.recipient_invite set status = 'claimable', recipient_party_id = '00000000-0000-7000-8000-000000110498', updated_at = now() where id = '00000000-0000-7000-8000-000000110401';
-- expect: ok 1
update ops.recipient_invite set sender_told_at = now(), reconciled_at = now() where id = '00000000-0000-7000-8000-000000110401';
-- expect: error 42501
update ops.recipient_invite set sender_party_id = '00000000-0000-7000-8000-000000110497' where id = '00000000-0000-7000-8000-000000110401';
-- expect: error 42501
update ops.recipient_invite set phone_index = decode(repeat('00', 32), 'hex') where id = '00000000-0000-7000-8000-000000110401';
-- expect: error 42501
delete from ops.recipient_invite where id = '00000000-0000-7000-8000-000000110401';
-- expect: error 42501
update ops.recipient_invite_event set to_status = 'expired' where invite_id = '00000000-0000-7000-8000-000000110401';
-- expect: error 42501
delete from ops.recipient_invite_event where invite_id = '00000000-0000-7000-8000-000000110401';
-- expect: ok 1
insert into ops.recipient_invite_event (invite_id, from_status, to_status, at) values ('00000000-0000-7000-8000-000000110401', 'open', 'claimable', now());
-- expect: error 23505 constraint=recipient_invite_event_invite_id_to_status_key
insert into ops.recipient_invite_event (invite_id, from_status, to_status, at) values ('00000000-0000-7000-8000-000000110401', 'open', 'claimable', now());
-- expect: ok 1
select pg_advisory_xact_lock(hashtextextended('recipient-invite:' || '00000000-0000-7000-8000-000000110499', 0));
-- expect: rows [["advisory","1"]]
select locktype::text, objsubid::text from pg_locks where locktype = 'advisory' and pid = pg_backend_pid();

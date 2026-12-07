-- Source: handoff/done/T-1109-request-link.md (steps 7 to 23). Migration ledger/0036: ops.request_link (column-level update grant,
-- unique token hash, checks, trigger request_link_guard: a link leaves open once and never changes again).
-- The races of steps 24 to 29 are in probes.test.mjs.
-- case: request_link: checks, column grants and the one-way status trigger
-- role: superuser
-- expect: rows [["read committed"]]
select current_setting('default_transaction_isolation');
-- role: club_app
-- expect: ok 1
insert into ops.request_link (id, requester_party_id, token_hash, amount_minor, currency, note, status, created_at, expires_at, updated_at) values ('00000000-0000-7000-8000-000000110901', '00000000-0000-7000-8000-000000110999', decode(repeat('ab', 32), 'hex'), 25000, 'ILS', 'rent', 'open', now(), now() + interval '14 days', now());
-- expect: error 23505 constraint=request_link_token_hash_key
insert into ops.request_link (id, requester_party_id, token_hash, amount_minor, currency, status, created_at, expires_at, updated_at) values ('00000000-0000-7000-8000-000000110902', '00000000-0000-7000-8000-000000110999', decode(repeat('ab', 32), 'hex'), 100, 'ILS', 'open', now(), now() + interval '14 days', now());
-- expect: error 23514 constraint=request_link_token_hash_check
insert into ops.request_link (id, requester_party_id, token_hash, amount_minor, currency, status, created_at, expires_at, updated_at) values ('00000000-0000-7000-8000-000000110903', '00000000-0000-7000-8000-000000110999', decode(repeat('ac', 31), 'hex'), 100, 'ILS', 'open', now(), now() + interval '14 days', now());
-- expect: error 23514 constraint=request_link_amount_minor_check
insert into ops.request_link (id, requester_party_id, token_hash, amount_minor, currency, status, created_at, expires_at, updated_at) values ('00000000-0000-7000-8000-000000110904', '00000000-0000-7000-8000-000000110999', decode(repeat('ad', 32), 'hex'), 0, 'ILS', 'open', now(), now() + interval '14 days', now());
-- expect: error 23514 constraint=request_link_note_check
insert into ops.request_link (id, requester_party_id, token_hash, amount_minor, currency, note, status, created_at, expires_at, updated_at) values ('00000000-0000-7000-8000-000000110905', '00000000-0000-7000-8000-000000110999', decode(repeat('ae', 32), 'hex'), 100, 'ILS', repeat('x', 141), 'open', now(), now() + interval '14 days', now());
-- expect: error 23514 constraint=request_link_check
insert into ops.request_link (id, requester_party_id, token_hash, amount_minor, currency, status, created_at, expires_at, updated_at) values ('00000000-0000-7000-8000-000000110906', '00000000-0000-7000-8000-000000110999', decode(repeat('af', 32), 'hex'), 100, 'ILS', 'open', now(), now(), now());
-- expect: error 23514 constraint=request_link_check1
insert into ops.request_link (id, requester_party_id, token_hash, amount_minor, currency, status, created_at, expires_at, updated_at) values ('00000000-0000-7000-8000-000000110907', '00000000-0000-7000-8000-000000110999', decode(repeat('b0', 32), 'hex'), 100, 'ILS', 'claimed', now(), now() + interval '14 days', now());
-- expect: ok 1
insert into ops.payment_request (id, idempotency_key, requester_party_id, payer_party_id, amount_minor, currency, status, created_at, expires_at, updated_at) values ('00000000-0000-7000-8000-000000110911', 'request-link:00000000-0000-7000-8000-000000110901:claim', '00000000-0000-7000-8000-000000110999', '00000000-0000-7000-8000-000000110998', 25000, 'ILS', 'open', now(), now() + interval '14 days', now());
-- expect: error 23514 constraint=request_link_check2
update ops.request_link set status = 'claimed', payment_request_id = '00000000-0000-7000-8000-000000110911', claimed_by_party_id = '00000000-0000-7000-8000-000000110999', updated_at = now() where id = '00000000-0000-7000-8000-000000110901';
-- expect: ok 1
update ops.request_link set status = 'claimed', payment_request_id = '00000000-0000-7000-8000-000000110911', claimed_by_party_id = '00000000-0000-7000-8000-000000110998', updated_at = now() where id = '00000000-0000-7000-8000-000000110901';
-- expect: error 42501
update ops.request_link set requester_party_id = '00000000-0000-7000-8000-000000110997' where id = '00000000-0000-7000-8000-000000110901';
-- expect: error 42501
update ops.request_link set token_hash = decode(repeat('00', 32), 'hex') where id = '00000000-0000-7000-8000-000000110901';
-- expect: error 42501
update ops.request_link set amount_minor = 1 where id = '00000000-0000-7000-8000-000000110901';
-- expect: error 42501
delete from ops.request_link where id = '00000000-0000-7000-8000-000000110901';
-- expect: error 23514 message=is claimed, and a link that has left open never changes
update ops.request_link set status = 'open', updated_at = now() where id = '00000000-0000-7000-8000-000000110901';
-- expect: ok 1
insert into ops.request_link (id, requester_party_id, token_hash, amount_minor, currency, status, created_at, expires_at, updated_at) values ('00000000-0000-7000-8000-0000001109d1', '00000000-0000-7000-8000-000000110999', decode(repeat('c1', 32), 'hex'), 100, 'ILS', 'open', now(), now() + interval '14 days', now());
-- expect: ok 1
update ops.request_link set status = 'cancelled', updated_at = now() where id = '00000000-0000-7000-8000-0000001109d1';
-- expect: error 23514 message=is cancelled, and a link that has left open never changes
update ops.request_link set status = 'open', updated_at = now() where id = '00000000-0000-7000-8000-0000001109d1';
-- expect: ok 1
insert into ops.request_link (id, requester_party_id, token_hash, amount_minor, currency, status, created_at, expires_at, updated_at) values ('00000000-0000-7000-8000-0000001109d2', '00000000-0000-7000-8000-000000110999', decode(repeat('c2', 32), 'hex'), 100, 'ILS', 'open', now(), now() + interval '14 days', now());
-- expect: ok 1
update ops.request_link set status = 'expired', updated_at = now() where id = '00000000-0000-7000-8000-0000001109d2';
-- expect: error 23514 message=is expired, and a link that has left open never changes
update ops.request_link set status = 'open', updated_at = now() where id = '00000000-0000-7000-8000-0000001109d2';
-- expect: error 23514 message=is cancelled, and a link that has left open never changes
update ops.request_link set status = 'expired', updated_at = now() where id = '00000000-0000-7000-8000-0000001109d1';
-- expect: error 23514 message=is expired, and a link that has left open never changes
update ops.request_link set status = 'cancelled', updated_at = now() where id = '00000000-0000-7000-8000-0000001109d2';

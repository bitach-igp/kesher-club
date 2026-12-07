-- Source: handoff/done/T-0650-us-banking.md (steps 6 to 12). Migration org/0011: the insert-only status log org.institution_us_banking_event
-- (current status is the latest row by seq) and the adapter's idempotency ledger org.us_banking_key.
-- case: club_app appends status rows, the latest by seq is current; a bogus status is refused; the log cannot be updated or deleted
-- role: superuser
-- expect: ok 1
insert into org.institution (id, name, market) values ('00000000-0000-7000-8000-000000065001', 'Handoff Yeshiva', 'IL');
-- role: club_app
-- expect: ok 1
insert into org.institution_us_banking_event (id, institution_id, holder, status, provider_status, shares_platform_account, idempotency_key, at) values ('00000000-0000-7000-8000-000000065002', '00000000-0000-7000-8000-000000065001', 'institution', 'pending', null, false, 't0650-link-1', now());
-- expect: ok 1
insert into org.institution_us_banking_event (id, institution_id, holder, status, provider_status, shares_platform_account, idempotency_key, at) values ('00000000-0000-7000-8000-000000065003', '00000000-0000-7000-8000-000000065001', 'institution', 'rejected', 'rejected', false, null, now());
-- expect: ok 1
insert into org.institution_us_banking_event (id, institution_id, holder, status, provider_status, shares_platform_account, idempotency_key, at) values ('00000000-0000-7000-8000-000000065004', '00000000-0000-7000-8000-000000065001', 'institution', 'pending', null, false, 't0650-link-2', now());
-- expect: rows [["pending"]]
select status::text from org.institution_us_banking_event where institution_id = '00000000-0000-7000-8000-000000065001' order by seq desc limit 1;
-- expect: rows [["pending"],["rejected"],["pending"]]
select status::text from org.institution_us_banking_event where institution_id = '00000000-0000-7000-8000-000000065001' order by seq;
-- expect: error 23514 constraint=institution_us_banking_event_status_check
insert into org.institution_us_banking_event (id, institution_id, holder, status, at) values ('00000000-0000-7000-8000-000000065005', '00000000-0000-7000-8000-000000065001', 'institution', 'bogus', now());
-- expect: error 42501
update org.institution_us_banking_event set status = 'approved' where id = '00000000-0000-7000-8000-000000065002';
-- expect: error 42501
delete from org.institution_us_banking_event where id = '00000000-0000-7000-8000-000000065002';
-- expect: rows [["pending"]]
select status::text from org.institution_us_banking_event where id = '00000000-0000-7000-8000-000000065002';
-- case: us_banking_key keeps the first write of a key and cannot be updated
-- role: club_app
-- expect: ok 1
insert into org.us_banking_key (key, body_hash, result, created_at) values ('entity:t0650', 'hash-a', to_jsonb('ch1'::text), now()) on conflict (key) do nothing;
-- expect: ok 0
insert into org.us_banking_key (key, body_hash, result, created_at) values ('entity:t0650', 'hash-b', to_jsonb('ch2'::text), now()) on conflict (key) do nothing;
-- expect: rows [["hash-a","\"ch1\""]]
select body_hash::text, result::text from org.us_banking_key where key = 'entity:t0650';
-- expect: error 42501
update org.us_banking_key set body_hash = 'x' where key = 'entity:t0650';

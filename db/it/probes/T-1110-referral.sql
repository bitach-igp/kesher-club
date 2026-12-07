-- Source: handoff/done/T-1110-referral.md (steps 7 to 23 and 30). Migration identity/0010: identity.referral_code (one code per member, 8 symbols of
-- a 32-symbol alphabet) and the insert-only identity.referral_attribution (the first attribution of a referred member stands, no self-credit).
-- Since identity/0012 (T-1137) the primary key of referral_code is gone and the member's key is the unique (party_id, generation) index, so
-- a second code for one member fails on referral_code_party_generation_idx now, not referral_code_pkey (step 11).
-- The races of steps 24 to 29 need two live sessions and are not ported here (the runner's SQL fixtures are one transaction); the one
-- statement of step 28 is run twice in one session below, which shows the outcome of the race (the first credit stands) and nothing about the lock.
-- case: codes are unique per member and per code and obey the alphabet, length and case checks
-- expect: rows [["read committed"]]
select current_setting('default_transaction_isolation');
-- role: club_app
-- expect: ok 1
insert into identity.referral_code (party_id, code, created_at) values ('00000000-0000-7000-8000-000000111001', 'KM7Q2XDA', now());
-- expect: ok 1
insert into identity.referral_code (party_id, code, created_at) values ('00000000-0000-7000-8000-000000111002', 'T4HNW9RB', now());
-- expect: error 23505 constraint=referral_code_code_idx
insert into identity.referral_code (party_id, code, created_at) values ('00000000-0000-7000-8000-000000111003', 'KM7Q2XDA', now());
-- Changed since the handoff (it recorded referral_code_pkey): identity/0012 replaced the primary key with the (party_id, generation) unique index.
-- expect: error 23505 constraint=referral_code_party_generation_idx
insert into identity.referral_code (party_id, code, created_at) values ('00000000-0000-7000-8000-000000111001', 'ZZZZZZZZ', now());
-- expect: error 23514 constraint=referral_code_code_check
insert into identity.referral_code (party_id, code, created_at) values ('00000000-0000-7000-8000-000000111003', 'km7q2xda', now());
-- expect: error 23514 constraint=referral_code_code_check
insert into identity.referral_code (party_id, code, created_at) values ('00000000-0000-7000-8000-000000111003', 'KM7Q2XD0', now());
-- expect: error 23514 constraint=referral_code_code_check
insert into identity.referral_code (party_id, code, created_at) values ('00000000-0000-7000-8000-000000111003', 'KM7Q2XDO', now());
-- expect: error 23514 constraint=referral_code_code_check
insert into identity.referral_code (party_id, code, created_at) values ('00000000-0000-7000-8000-000000111003', 'KM7Q2XD', now());
-- case: the first attribution stands, no self-credit, and nothing in the referral tables can be updated, deleted or truncated
-- role: club_app
-- expect: ok 1
insert into identity.referral_code (party_id, code, created_at) values ('00000000-0000-7000-8000-000000111001', 'KM7Q2XDA', now());
-- expect: ok 1
insert into identity.referral_code (party_id, code, created_at) values ('00000000-0000-7000-8000-000000111002', 'T4HNW9RB', now());
-- expect: ok 1
insert into identity.referral_attribution (id, referred_party_id, ambassador_party_id, recorded_at) values ('00000000-0000-7000-8000-000000111201', '00000000-0000-7000-8000-000000111101', '00000000-0000-7000-8000-000000111001', now());
-- expect: error 23505 constraint=referral_attribution_referred_idx
insert into identity.referral_attribution (id, referred_party_id, ambassador_party_id, recorded_at) values ('00000000-0000-7000-8000-000000111202', '00000000-0000-7000-8000-000000111101', '00000000-0000-7000-8000-000000111002', now());
-- expect: error 23514 constraint=referral_attribution_check
insert into identity.referral_attribution (id, referred_party_id, ambassador_party_id, recorded_at) values ('00000000-0000-7000-8000-000000111203', '00000000-0000-7000-8000-000000111001', '00000000-0000-7000-8000-000000111001', now());
-- expect: error 42501
update identity.referral_attribution set ambassador_party_id = '00000000-0000-7000-8000-000000111002' where referred_party_id = '00000000-0000-7000-8000-000000111101';
-- expect: error 42501
delete from identity.referral_attribution where referred_party_id = '00000000-0000-7000-8000-000000111101';
-- expect: error 42501
truncate identity.referral_attribution;
-- expect: error 42501
update identity.referral_code set code = 'QQQQQQQQ' where party_id = '00000000-0000-7000-8000-000000111001';
-- expect: error 42501
delete from identity.referral_code where party_id = '00000000-0000-7000-8000-000000111001';
-- expect: error 42501
truncate identity.referral_code;
-- expect: rows [["read committed"]]
select current_setting('transaction_isolation');
-- case: the sign-up credit statement credits once, and the ambassador's counts read across schemas as the app role
-- role: club_app
-- expect: ok 1
insert into identity.referral_code (party_id, code, created_at) values ('00000000-0000-7000-8000-000000111001', 'KM7Q2XDA', now());
-- expect: ok 1
insert into identity.referral_code (party_id, code, created_at) values ('00000000-0000-7000-8000-000000111002', 'T4HNW9RB', now());
-- expect: ok 1
insert into identity.referral_attribution (id, referred_party_id, ambassador_party_id, recorded_at) values ('00000000-0000-7000-8000-000000111201', '00000000-0000-7000-8000-000000111101', '00000000-0000-7000-8000-000000111001', now());
-- expect: ok 1
insert into identity.referral_attribution (id, referred_party_id, ambassador_party_id, recorded_at) select '00000000-0000-7000-8000-000000111301', '00000000-0000-7000-8000-000000111102', c.party_id, now() from identity.referral_code c where c.code = 'KM7Q2XDA' and c.party_id <> '00000000-0000-7000-8000-000000111102' on conflict do nothing;
-- expect: ok 0
insert into identity.referral_attribution (id, referred_party_id, ambassador_party_id, recorded_at) select '00000000-0000-7000-8000-000000111302', '00000000-0000-7000-8000-000000111102', c.party_id, now() from identity.referral_code c where c.code = 'T4HNW9RB' and c.party_id <> '00000000-0000-7000-8000-000000111102' on conflict do nothing;
-- expect: rows [["00000000-0000-7000-8000-000000111001","1"]]
select ambassador_party_id::text, (select count(*) from identity.referral_attribution where referred_party_id = '00000000-0000-7000-8000-000000111102')::text from identity.referral_attribution where referred_party_id = '00000000-0000-7000-8000-000000111102';
-- expect: ok 1
insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at, updated_at) values ('kyc-t1110', '00000000-0000-7000-8000-000000111101', 'T1', 'IL', 'sim', 'approved', now(), now() + interval '1 day', now());
-- expect: ok 1
insert into ops.transfer (id, idempotency_key, kind, from_party_id, to_party_id, amount_minor, currency, state, market, created_at, updated_at) values ('00000000-0000-7000-8000-000000111401', 'k-t1110', 'p2p', '00000000-0000-7000-8000-000000111101', '00000000-0000-7000-8000-000000111999', 100, 'ILS', 'settled', 'IL', now(), now());
-- expect: ok 1
insert into ops.transfer_event (transfer_id, to_state, at) values ('00000000-0000-7000-8000-000000111401', 'settled', now());
-- expect: rows [["2","1","1"]]
select count(x.referred_party_id)::text, (count(x.referred_party_id) filter (where exists (select 1 from identity.kyc_session k where k.party_id = x.referred_party_id and k.status = 'approved')))::text, (count(x.referred_party_id) filter (where exists (select 1 from ops.transfer t join ops.transfer_event e on e.transfer_id = t.id where t.kind = 'p2p' and t.from_party_id = x.referred_party_id and e.to_state = 'settled')))::text from identity.referral_attribution x where x.ambassador_party_id = '00000000-0000-7000-8000-000000111001';

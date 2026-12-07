-- Source: handoff/done/T-1137-referral-follow-ups.md (steps 8 to 28). Migration identity/0012: identity.referral_code goes from one row per member
-- to one active code per member (generation, replaces_generation, unique (party_id, generation), the NOT VALID checks) and the insert-only
-- identity.referral_code_state records which generation was revoked. Not ported: the rotation races of steps 29 to 34 (two live sessions,
-- the runner's SQL fixtures are one transaction) and steps 35 to 47 (0012 applied over existing data in a second database, club_old).
-- case: the constraints of referral_code are the three recorded, the two new ones NOT VALID, and there is no primary key
-- expect: rows [["referral_code_code_check","true"],["referral_code_generation_check","false"],["referral_code_replaces_fkey","false"]]
select conname::text, convalidated::text from pg_constraint where conrelid = 'identity.referral_code'::regclass order by conname;
-- expect: rows [["party_id","true"],["generation","true"],["replaces_generation","false"]]
select attname::text, attnotnull::text from pg_attribute where attrelid = 'identity.referral_code'::regclass and attname in ('party_id', 'generation', 'replaces_generation') and attnum > 0 and not attisdropped order by attnum;
-- case: a member holds one active code, a rotation names the revoked generation it replaces, and a revoked code stays on record
-- role: club_app
-- expect: ok 1
insert into identity.referral_code (party_id, code, created_at) values ('00000000-0000-7000-8000-000001137001', 'KM7Q2XDA', now());
-- expect: ok 1
insert into identity.referral_attribution (id, referred_party_id, ambassador_party_id, recorded_at) values ('00000000-0000-7000-8000-000001137101', '00000000-0000-7000-8000-000001137201', '00000000-0000-7000-8000-000001137001', now());
-- expect: error 23505 constraint=referral_code_party_generation_idx
insert into identity.referral_code (party_id, code, created_at) values ('00000000-0000-7000-8000-000001137001', 'T4HNW9RB', now());
-- expect: error 23503 constraint=referral_code_replaces_fkey
insert into identity.referral_code (party_id, code, created_at, generation, replaces_generation) values ('00000000-0000-7000-8000-000001137001', 'T4HNW9RB', now(), 2, 1);
-- expect: error 23514 constraint=referral_code_generation_check
insert into identity.referral_code (party_id, code, created_at, generation) values ('00000000-0000-7000-8000-000001137001', 'T4HNW9RB', now(), 2);
-- expect: error 23514 constraint=referral_code_generation_check
insert into identity.referral_code (party_id, code, created_at, generation, replaces_generation) values ('00000000-0000-7000-8000-000001137001', 'T4HNW9RB', now(), 3, 1);
-- expect: error 23514 constraint=referral_code_generation_check
insert into identity.referral_code (party_id, code, created_at, generation, replaces_generation) values ('00000000-0000-7000-8000-000001137001', 'T4HNW9RB', now(), 0, null);
-- expect: error 23503 constraint=referral_code_state_party_id_generation_fkey
insert into identity.referral_code_state (id, party_id, generation, revoked_at) values ('00000000-0000-7000-8000-000001137102', '00000000-0000-7000-8000-000001137001', 2, now());
-- expect: ok 1
insert into identity.referral_code_state (id, party_id, generation, revoked_at) values ('00000000-0000-7000-8000-000001137102', '00000000-0000-7000-8000-000001137001', 1, now());
-- expect: error 23505 constraint=referral_code_state_party_generation_idx
insert into identity.referral_code_state (id, party_id, generation, revoked_at) values ('00000000-0000-7000-8000-000001137103', '00000000-0000-7000-8000-000001137001', 1, now());
-- expect: ok 1
insert into identity.referral_code (party_id, code, created_at, generation, replaces_generation) values ('00000000-0000-7000-8000-000001137001', 'T4HNW9RB', now(), 2, 1);
-- expect: error 23505 constraint=referral_code_party_generation_idx
insert into identity.referral_code (party_id, code, created_at, generation, replaces_generation) values ('00000000-0000-7000-8000-000001137001', 'ZZZZZZZZ', now(), 2, 1);
-- expect: error 23503 constraint=referral_code_replaces_fkey
insert into identity.referral_code (party_id, code, created_at, generation, replaces_generation) values ('00000000-0000-7000-8000-000001137001', 'ZZZZZZZZ', now(), 3, 2);
-- expect: error 23505 constraint=referral_code_code_idx
insert into identity.referral_code (party_id, code, created_at) values ('00000000-0000-7000-8000-000001137002', 'T4HNW9RB', now());
-- expect: error 23502 message=null value in column "party_id"
insert into identity.referral_code (party_id, code, created_at) values (null, 'ZZZZZZZZ', now());
-- expect: rows [["1","KM7Q2XDA","1"],["2","T4HNW9RB","0"]]
select c.generation::text, c.code::text, (select count(*) from identity.referral_code_state s where s.party_id = c.party_id and s.generation = c.generation)::text from identity.referral_code c where c.party_id = '00000000-0000-7000-8000-000001137001' order by c.generation;
-- A sign-up carrying the revoked code, an unknown code and the active code (the service's own statement).
-- expect: ok 0
insert into identity.referral_attribution (id, referred_party_id, ambassador_party_id, recorded_at) select '00000000-0000-7000-8000-000001137302', '00000000-0000-7000-8000-000001137202', c.party_id, now() from identity.referral_code c where c.code = 'KM7Q2XDA' and c.party_id <> '00000000-0000-7000-8000-000001137202' and not exists (select 1 from identity.referral_code_state s where s.party_id = c.party_id and s.generation = c.generation) on conflict do nothing;
-- expect: ok 0
insert into identity.referral_attribution (id, referred_party_id, ambassador_party_id, recorded_at) select '00000000-0000-7000-8000-000001137303', '00000000-0000-7000-8000-000001137203', c.party_id, now() from identity.referral_code c where c.code = 'ZZZZZZZZ' and c.party_id <> '00000000-0000-7000-8000-000001137203' and not exists (select 1 from identity.referral_code_state s where s.party_id = c.party_id and s.generation = c.generation) on conflict do nothing;
-- expect: ok 1
insert into identity.referral_attribution (id, referred_party_id, ambassador_party_id, recorded_at) select '00000000-0000-7000-8000-000001137304', '00000000-0000-7000-8000-000001137204', c.party_id, now() from identity.referral_code c where c.code = 'T4HNW9RB' and c.party_id <> '00000000-0000-7000-8000-000001137204' and not exists (select 1 from identity.referral_code_state s where s.party_id = c.party_id and s.generation = c.generation) on conflict do nothing;
-- expect: rows [["2","0"]]
select (select count(*) from identity.referral_attribution where ambassador_party_id = '00000000-0000-7000-8000-000001137001')::text, (select count(*) from identity.referral_attribution where referred_party_id in ('00000000-0000-7000-8000-000001137202', '00000000-0000-7000-8000-000001137203'))::text;
-- expect: error 42501
update identity.referral_code_state set revoked_at = now() where party_id = '00000000-0000-7000-8000-000001137001';
-- expect: error 42501
delete from identity.referral_code_state where party_id = '00000000-0000-7000-8000-000001137001';
-- expect: error 42501
truncate identity.referral_code_state;
-- expect: error 42501
update identity.referral_code set code = 'QQQQQQQQ' where party_id = '00000000-0000-7000-8000-000001137001';
-- expect: error 42501
delete from identity.referral_code where party_id = '00000000-0000-7000-8000-000001137001';
-- expect: error 42501
truncate identity.referral_code;
-- expect: error 42501
update identity.referral_code set generation = 9 where party_id = '00000000-0000-7000-8000-000001137001';
-- expect: error 42501
update identity.referral_attribution set ambassador_party_id = '00000000-0000-7000-8000-000001137002' where referred_party_id = '00000000-0000-7000-8000-000001137201';
-- expect: error 42501
delete from identity.referral_attribution where referred_party_id = '00000000-0000-7000-8000-000001137201';
-- expect: error 42501
truncate identity.referral_attribution;
-- expect: rows [["read committed"]]
select current_setting('transaction_isolation');

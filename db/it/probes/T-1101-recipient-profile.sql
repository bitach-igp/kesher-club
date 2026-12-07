-- Source: handoff/done/T-1101-recipient-profile.md (steps 8 to 21). Migration identity/0009: identity.recipient_profile (current row per member,
-- club_app select, insert, update) and identity.recipient_profile_history (insert-only for club_app, unique (party_id, revision)).
-- The advisory-lock race of steps 22 to 26 needs two live sessions and is not ported here (the runner's SQL fixtures are one transaction).
-- case: a profile and its history are written, updated and refused as recorded; the history cannot be updated, deleted or truncated
-- role: club_app
-- expect: ok 1
insert into identity.recipient_profile (party_id, category, updated_at) values ('00000000-0000-7000-8000-000001101001', 'soldier', now());
-- expect: ok 1
insert into identity.recipient_profile_history (id, party_id, revision, category, recorded_at) values ('00000000-0000-7000-8000-000001101101', '00000000-0000-7000-8000-000001101001', 1, 'soldier', now());
-- expect: ok 1
update identity.recipient_profile set category = 'lone_soldier', updated_at = now() where party_id = '00000000-0000-7000-8000-000001101001';
-- expect: ok 1
insert into identity.recipient_profile_history (id, party_id, revision, category, program, israel_connection, recorded_at) values ('00000000-0000-7000-8000-000001101102', '00000000-0000-7000-8000-000001101001', 2, 'lone_soldier', '\x01', '\x02', now());
-- expect: error 23514 constraint=recipient_profile_category_check
insert into identity.recipient_profile (party_id, category, updated_at) values ('00000000-0000-7000-8000-000001101002', 'astronaut', now());
-- expect: error 23514 constraint=recipient_profile_history_category_check
insert into identity.recipient_profile_history (id, party_id, revision, category, recorded_at) values ('00000000-0000-7000-8000-000001101103', '00000000-0000-7000-8000-000001101001', 3, 'astronaut', now());
-- expect: error 23505 constraint=recipient_profile_history_revision_idx
insert into identity.recipient_profile_history (id, party_id, revision, category, recorded_at) values ('00000000-0000-7000-8000-000001101104', '00000000-0000-7000-8000-000001101001', 2, 'other', now());
-- expect: error 23514 constraint=recipient_profile_history_revision_check
insert into identity.recipient_profile_history (id, party_id, revision, category, recorded_at) values ('00000000-0000-7000-8000-000001101105', '00000000-0000-7000-8000-000001101001', 0, 'other', now());
-- expect: error 42501
update identity.recipient_profile_history set category = 'other' where party_id = '00000000-0000-7000-8000-000001101001';
-- expect: error 42501
delete from identity.recipient_profile_history where party_id = '00000000-0000-7000-8000-000001101001';
-- expect: error 42501
truncate identity.recipient_profile_history;
-- expect: rows [["lone_soldier"]]
select category::text from identity.recipient_profile where party_id = '00000000-0000-7000-8000-000001101001';
-- expect: rows [["1","soldier"],["2","lone_soldier"]]
select revision::text, category::text from identity.recipient_profile_history where party_id = '00000000-0000-7000-8000-000001101001' order by revision;
-- case: club_app holds insert, select, update on the profile and insert, select only on the history
-- expect: rows [["recipient_profile","INSERT"],["recipient_profile","SELECT"],["recipient_profile","UPDATE"],["recipient_profile_history","INSERT"],["recipient_profile_history","SELECT"]]
select table_name::text, privilege_type::text from information_schema.role_table_grants where table_schema = 'identity' and table_name like 'recipient_profile%' and grantee = 'club_app' order by table_name, privilege_type;

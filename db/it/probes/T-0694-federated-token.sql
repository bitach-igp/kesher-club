-- Source: handoff/done/T-0694-federated-token.md (steps 6 to 16). Migration identity/0006: identity.federated_token, the sealed Apple refresh
-- token: primary key (party_id, provider), provider check, club_app select, insert and delete only.
-- case: the table shape and the club_app grants are exactly as recorded
-- expect: rows [["party_id","uuid","NO"],["provider","text","NO"],["refresh_token_sealed","bytea","NO"],["created_at","timestamp with time zone","NO"]]
select column_name::text, data_type::text, is_nullable::text from information_schema.columns where table_schema = 'identity' and table_name = 'federated_token' order by ordinal_position;
-- expect: rows [["DELETE"],["INSERT"],["SELECT"]]
select privilege_type::text from information_schema.role_table_grants where table_schema = 'identity' and table_name = 'federated_token' and grantee = 'club_app' order by privilege_type;
-- case: one token per member and provider, only apple and google, a sealed token is required, no update, delete returns the row
-- role: club_app
-- expect: ok 1
insert into identity.federated_token (party_id, provider, refresh_token_sealed, created_at) values ('00000000-0000-7000-8000-000000069401', 'apple', decode('0102030405', 'hex'), now());
-- expect: error 23505 constraint=federated_token_pkey
insert into identity.federated_token (party_id, provider, refresh_token_sealed, created_at) values ('00000000-0000-7000-8000-000000069401', 'apple', decode('0a0b0c', 'hex'), now());
-- expect: error 23514 constraint=federated_token_provider_check
insert into identity.federated_token (party_id, provider, refresh_token_sealed, created_at) values ('00000000-0000-7000-8000-000000069402', 'facebook', decode('01', 'hex'), now());
-- expect: error 23502
insert into identity.federated_token (party_id, provider, refresh_token_sealed, created_at) values ('00000000-0000-7000-8000-000000069403', 'apple', null, now());
-- expect: rows [["00000000-0000-7000-8000-000000069401","apple"]]
select party_id::text, provider::text from identity.federated_token where party_id in ('00000000-0000-7000-8000-000000069401', '00000000-0000-7000-8000-000000069402', '00000000-0000-7000-8000-000000069403');
-- expect: error 42501
update identity.federated_token set provider = 'google' where party_id = '00000000-0000-7000-8000-000000069401';
-- expect: rows [["00000000-0000-7000-8000-000000069401"]]
delete from identity.federated_token where party_id = '00000000-0000-7000-8000-000000069401' and provider = 'apple' returning party_id::text;
-- case: club_app may insert the link row in ops.external_ref but not delete it
-- role: club_app
-- expect: ok 1
insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('member', '00000000-0000-7000-8000-000000069401', 'apple', 'sub-69401');
-- expect: error 42501
delete from ops.external_ref where provider = 'apple' and external_id = 'sub-69401';

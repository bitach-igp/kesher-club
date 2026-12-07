-- Source: handoff/done/T-0682-ceremony-step-up.md (steps 7 to 16). Migration identity/0005: identity.passkey_ceremony (one live ceremony per
-- kind and session) and identity.step_up_token (one token per session). Steps 4 to 6 (apply, apply again, table list) are T-0091's.
-- Steps 15 and 16 deleted every expired row in the table; here they are scoped to this case's session, so the case asserts its own rows only.
-- case: one live ceremony per kind and session, a bogus kind is refused, the upsert replaces the ceremony, a ceremony is consumed once
-- role: club_app
-- expect: ok 1
insert into identity.passkey_ceremony (ceremony_id, kind, session_id, party_id, options, issued_at) values ('00000000-0000-7000-8000-000000068201', 'step_up', 'sess-682', 'p-682', '{"challenge":"c1"}'::jsonb, now());
-- expect: error 23505 constraint=passkey_ceremony_kind_session_id_key
insert into identity.passkey_ceremony (ceremony_id, kind, session_id, party_id, options, issued_at) values ('00000000-0000-7000-8000-000000068202', 'step_up', 'sess-682', 'p-682', '{"challenge":"c2"}'::jsonb, now());
-- expect: error 23514 constraint=passkey_ceremony_kind_check
insert into identity.passkey_ceremony (ceremony_id, kind, session_id, party_id, options, issued_at) values ('00000000-0000-7000-8000-000000068203', 'bogus', 'sess-682', 'p-682', '{}'::jsonb, now());
-- expect: ok 1
insert into identity.passkey_ceremony (ceremony_id, kind, session_id, party_id, options, issued_at) values ('00000000-0000-7000-8000-000000068201', 'step_up', 'sess-682', 'p-682', '{"challenge":"c1"}'::jsonb, now()) on conflict (kind, session_id) do update set ceremony_id = excluded.ceremony_id, options = excluded.options, issued_at = excluded.issued_at, consumed_at = null;
-- expect: rows [["00000000-0000-7000-8000-000000068201"]]
update identity.passkey_ceremony set consumed_at = now() where kind = 'step_up' and session_id = 'sess-682' and consumed_at is null returning ceremony_id::text;
-- expect: rows []
update identity.passkey_ceremony set consumed_at = now() where kind = 'step_up' and session_id = 'sess-682' and consumed_at is null returning ceremony_id::text;
-- expect: rows [["00000000-0000-7000-8000-000000068201"]]
delete from identity.passkey_ceremony where issued_at < now() + interval '1 hour' and session_id = 'sess-682' returning ceremony_id::text;
-- case: one step-up token per session, and club_app may delete expired tokens
-- role: club_app
-- expect: ok 1
insert into identity.step_up_token (session_id, token_hash, expires_at) values ('sess-682', 'hash-682', now() + interval '5 minutes');
-- expect: error 23505 constraint=step_up_token_pkey
insert into identity.step_up_token (session_id, token_hash, expires_at) values ('sess-682', 'hash-682b', now() + interval '5 minutes');
-- expect: rows [["sess-682"]]
delete from identity.step_up_token where expires_at < now() + interval '1 hour' and session_id = 'sess-682' returning session_id::text;

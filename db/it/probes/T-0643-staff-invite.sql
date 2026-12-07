-- Source: handoff/done/T-0643-staff-invite.md (steps 6 to 9). Migration org/0010: org.staff_invite and its acceptances.
-- case: club_app records an invite and accepts it once; a second acceptance is refused by the primary key; the invite cannot be updated
-- role: superuser
-- expect: ok 1
insert into org.institution (id, name, market) values ('00000000-0000-7000-8000-000000064301', 'Handoff Yeshiva', 'IL');
-- role: club_app
-- expect: ok 1
insert into org.staff_invite (id, institution_id, idempotency_key, role, channel, recipient_hash, token_hash, invited_by, sent_at, expires_at) values ('00000000-0000-7000-8000-000000064302', '00000000-0000-7000-8000-000000064301', 't0643-invite', 'finance', 'email', 'hash-recipient', 'hash-token', '00000000-0000-7000-8000-0000000643a0', now(), now() + interval '7 days');
-- expect: ok 1
insert into org.staff_invite_acceptance (invite_id, party_id, accepted_at) values ('00000000-0000-7000-8000-000000064302', '00000000-0000-7000-8000-0000000643b0', now());
-- expect: error 23505 constraint=staff_invite_acceptance_pkey
insert into org.staff_invite_acceptance (invite_id, party_id, accepted_at) values ('00000000-0000-7000-8000-000000064302', '00000000-0000-7000-8000-0000000643c0', now());
-- expect: error 42501
update org.staff_invite set role = 'admin' where id = '00000000-0000-7000-8000-000000064302';
-- expect: rows [["finance","00000000-0000-7000-8000-0000000643b0"]]
select i.role::text, a.party_id::text from org.staff_invite i join org.staff_invite_acceptance a on a.invite_id = i.id where i.id = '00000000-0000-7000-8000-000000064302';

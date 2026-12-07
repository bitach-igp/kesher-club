-- Source: handoff/done/T-0306-funder-invite.md (steps 6 to 10). Migration billing/0003: one open invite per funder and contact; no delete grant.
-- case: one open invite per funder and contact, no delete, status update allowed
-- role: superuser
-- expect: ok 1
insert into billing.plan (code, name) values ('t0306-check', 'Handoff check');
-- expect: ok 1
insert into billing.plan_version (plan_code, version, price_minor, currency, term_months, effective_from) values ('t0306-check', 1, 4900, 'USD', 10, now());
-- role: club_app
-- expect: ok 1
insert into billing.funder_invite (id, idempotency_key, funder_party_id, member_name, contact_kind, contact, plan_code, plan_version, token_hash, status, expires_at, last_sent_at, created_at) values ('00000000-0000-7000-8000-000000030601', 't0306-a', '00000000-0000-7000-8000-0000000306f0', 'Dana Example', 'phone', '+15555550101', 't0306-check', 1, 'hash-a', 'open', now() + interval '7 days', now(), now());
-- expect: error 23505 constraint=funder_invite_one_open
insert into billing.funder_invite (id, idempotency_key, funder_party_id, member_name, contact_kind, contact, plan_code, plan_version, token_hash, status, expires_at, last_sent_at, created_at) values ('00000000-0000-7000-8000-000000030602', 't0306-b', '00000000-0000-7000-8000-0000000306f0', 'Dana Example', 'phone', '+15555550101', 't0306-check', 1, 'hash-b', 'open', now() + interval '7 days', now(), now());
-- expect: error 42501
delete from billing.funder_invite;
-- expect: ok 1
update billing.funder_invite set status = 'cancelled' where id = '00000000-0000-7000-8000-000000030601';
-- expect: rows [["cancelled"]]
select status::text from billing.funder_invite where id = '00000000-0000-7000-8000-000000030601';

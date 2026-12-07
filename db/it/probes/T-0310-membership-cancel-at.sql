-- Source: handoff/done/T-0310-membership-cancel-at.md (steps 6 to 8). Migration billing/0004 added billing.membership.cancel_at.
-- case: club_app can set cancel_at on an existing membership
-- role: superuser
-- expect: ok 1
insert into billing.plan (code, name) values ('t0310-check', 'Handoff check');
-- expect: ok 1
insert into billing.plan_version (plan_code, version, price_minor, currency, term_months, effective_from) values ('t0310-check', 1, 4900, 'USD', 10, now());
-- expect: ok 1
insert into billing.membership (id, idempotency_key, member_party_id, funder_party_id, plan_code, plan_version, status, term_months, price_minor, currency) values ('00000000-0000-7000-8000-000000031001', 't0310-check', '00000000-0000-7000-8000-0000000310a0', '00000000-0000-7000-8000-0000000310b0', 't0310-check', 1, 'active', 10, 4900, 'USD');
-- role: club_app
-- expect: ok 1
update billing.membership set cancel_at = '2027-07-31T00:00:00Z' where id = '00000000-0000-7000-8000-000000031001';
-- role: superuser
-- expect: rows [["active","2027-07-31T00:00:00Z"]]
select status::text, to_char(cancel_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') from billing.membership where id = '00000000-0000-7000-8000-000000031001';

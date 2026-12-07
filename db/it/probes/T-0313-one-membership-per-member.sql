-- Source: handoff/done/T-0313-one-membership-per-member.md (step 7). Migration billing/0005: membership_one_open_per_member.
-- The five-way create race of step 6 is apps/api/src/billing/memberships.pg.test.ts and is not ported here.
-- case: a second open membership for one member is refused by the partial unique index
-- role: superuser
-- expect: ok 1
insert into billing.plan (code, name) values ('t0313-check', 'Handoff check');
-- expect: ok 1
insert into billing.plan_version (plan_code, version, price_minor, currency, term_months, effective_from) values ('t0313-check', 1, 4900, 'USD', 10, now());
-- expect: ok 1
insert into billing.membership (id, idempotency_key, member_party_id, funder_party_id, plan_code, plan_version, status, term_months, price_minor, currency) values ('00000000-0000-7000-8000-000000031301', 'dup-check-0', '00000000-0000-7000-8000-0000000313a0', '00000000-0000-7000-8000-0000000313b0', 't0313-check', 1, 'active', 10, 4900, 'USD');
-- expect: error 23505 constraint=membership_one_open_per_member
insert into billing.membership (id, idempotency_key, member_party_id, funder_party_id, plan_code, plan_version, status, term_months, price_minor, currency) select gen_random_uuid(), 'dup-check-1', member_party_id, funder_party_id, plan_code, plan_version, 'active', term_months, price_minor, currency from billing.membership where id = '00000000-0000-7000-8000-000000031301';

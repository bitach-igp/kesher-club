-- Source: handoff/done/T-0932-plan-versions.md (steps 5 to 9). Migrations billing/0002 and ledger/0025: a version is proposed and
-- approved by the app, which can never change its price.
-- case: plan_version: propose, approve, price never changes
-- role: club_app
-- expect: ok 1
insert into billing.plan (code, name) values ('t0932-check', 'Handoff check');
-- expect: ok 1
insert into billing.plan_version (plan_code, version, price_minor, currency, term_months, effective_from, state, market, proposed_by, reason) values ('t0932-check', 1, 18000, 'ILS', 10, now(), 'proposed', 'IL', 'finance-a', 'handoff check');
-- expect: ok 1
update billing.plan_version set state = 'active', decided_at = now() where plan_code = 't0932-check' and version = 1;
-- role: superuser
-- expect: rows [["t0932-check","1","active","IL"]]
select plan_code::text, version::text, state::text, market::text from billing.plan_version where plan_code = 't0932-check';
-- role: club_app
-- expect: error 42501
update billing.plan_version set price_minor = 1 where plan_code = 't0932-check';
-- role: superuser
-- expect: rows [["18000"]]
select price_minor::text from billing.plan_version where plan_code = 't0932-check';

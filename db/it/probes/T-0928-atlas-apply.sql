-- Source: handoff/done/T-0928-atlas-apply.md (steps 6 to 10). Migration addons/0003 and ledger/0022 (price_rule approval kind).
-- Step 7 updated the whole table when it ran; addons/0003 was narrowed to the state columns before merge (see T-0928-grant-recheck).
-- case: a price rule is proposed, activated, approved; an excessive margin is refused; no delete
-- role: club_app
-- expect: ok 1
insert into addons.price_rule (id, kind, provider, sku_pattern, margin_bps, floor_minor, currency, round_to_99, priority, active, proposed_by, reason) values ('00000000-0000-7000-8000-000000092800', 'esim', 'simulator', '^IL-', 2500, 0, 'USD', true, 10, false, 'finance-a', 'T-0928 check');
-- expect: ok 1
update addons.price_rule set active = true, activated_at = now() where id = '00000000-0000-7000-8000-000000092800';
-- expect: ok 1
insert into ops.approval_request (id, kind, subject, payload, required, scope, requested_by, status, expires_at, created_at) values ('00000000-0000-7000-8000-000000092801', 'price_rule', 'price_rule:00000000-0000-7000-8000-000000092800', '{}', 2, 'platform', '00000000-0000-7000-8000-000000092899', 'awaiting_second_approval', now() + interval '7 days', now());
-- expect: error 23514 constraint=price_rule_margin_bps_check
insert into addons.price_rule (id, kind, provider, sku_pattern, margin_bps, floor_minor, currency, priority, active) values ('00000000-0000-7000-8000-000000092802', 'esim', 'simulator', '.*', 25000, 0, 'USD', 10, false);
-- expect: error 42501
delete from addons.price_rule;

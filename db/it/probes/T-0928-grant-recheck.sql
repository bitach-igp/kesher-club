-- Source: handoff/done/T-0928-grant-recheck.md (steps 5 to 8). addons/0003 as narrowed: the app updates a rule's state columns only.
-- case: price_rule: state columns may change, pricing terms and deletes are refused
-- role: club_app
-- expect: ok 1
insert into addons.price_rule (id, kind, provider, sku_pattern, margin_bps, floor_minor, currency, round_to_99, priority, active, proposed_by, reason) values ('00000000-0000-7000-8000-000000092810', 'esim', 'simulator', '^IL-', 2500, 0, 'USD', true, 10, false, 'finance-a', 'T-0928 recheck');
-- expect: ok 1
update addons.price_rule set active = true, activated_at = now() where id = '00000000-0000-7000-8000-000000092810';
-- expect: error 42501
update addons.price_rule set margin_bps = 0;
-- expect: error 42501
delete from addons.price_rule;

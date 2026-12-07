-- Source: handoff/done/T-0652-fee-external-payment.md (steps 6 to 12). Migration org/0013: org.fee_us_collect and the insert-only
-- org.fee_external_payment (a provider payment ref is written once per kind).
-- case: a payment ref is written once per kind, a refund of the same ref is a different kind, an unknown kind and any update or delete are refused
-- role: superuser
-- expect: ok 1
insert into org.institution (id, name, market) values ('00000000-0000-7000-8000-000000065201', 'Handoff School', 'US');
-- expect: ok 1
insert into org.fee_batch (id, idempotency_key, institution_id, description, amount_minor, currency, due_at, member_count, request_hash, created_by, created_at) values ('00000000-0000-7000-8000-000000065202', 't0652-batch-01', '00000000-0000-7000-8000-000000065201', 'Tuition', 25000, 'USD', '2026-12-01', 1, 'h', '00000000-0000-7000-8000-000000065209', now());
-- expect: ok 1
insert into org.fee_item (id, institution_id, member_party_id, description, amount_minor, currency, status, due_at, created_at, batch_id) values ('00000000-0000-7000-8000-000000065203', '00000000-0000-7000-8000-000000065201', '00000000-0000-7000-8000-000000065209', 'Tuition', 25000, 'USD', 'due', '2026-12-01', now(), '00000000-0000-7000-8000-000000065202');
-- role: club_app
-- expect: ok 1
insert into org.fee_us_collect (fee_item_id, institution_id, batch_id, requested_by, created_at) values ('00000000-0000-7000-8000-000000065203', '00000000-0000-7000-8000-000000065201', '00000000-0000-7000-8000-000000065202', '00000000-0000-7000-8000-000000065209', now());
-- expect: ok 1
insert into org.fee_external_payment (id, fee_item_id, kind, provider_payment_ref, amount_minor, currency, at) values ('00000000-0000-7000-8000-000000065204', '00000000-0000-7000-8000-000000065203', 'payment', 'pay_t0652_1', 25000, 'USD', now());
-- expect: error 23505 constraint=fee_external_payment_provider_payment_ref_kind_key
insert into org.fee_external_payment (id, fee_item_id, kind, provider_payment_ref, amount_minor, currency, at) values ('00000000-0000-7000-8000-000000065205', '00000000-0000-7000-8000-000000065203', 'payment', 'pay_t0652_1', 25000, 'USD', now());
-- expect: ok 1
insert into org.fee_external_payment (id, fee_item_id, kind, provider_payment_ref, amount_minor, currency, at) values ('00000000-0000-7000-8000-000000065206', '00000000-0000-7000-8000-000000065203', 'refund', 'pay_t0652_1', 25000, 'USD', now());
-- expect: error 23514 constraint=fee_external_payment_kind_check
insert into org.fee_external_payment (id, fee_item_id, kind, provider_payment_ref, amount_minor, currency, at) values ('00000000-0000-7000-8000-000000065207', '00000000-0000-7000-8000-000000065203', 'bogus', 'pay_t0652_2', 25000, 'USD', now());
-- expect: error 42501
update org.fee_external_payment set amount_minor = 1 where id = '00000000-0000-7000-8000-000000065204';
-- expect: error 42501
delete from org.fee_external_payment where id = '00000000-0000-7000-8000-000000065204';
-- expect: rows [["payment","pay_t0652_1"],["refund","pay_t0652_1"]]
select kind::text, provider_payment_ref::text from org.fee_external_payment where fee_item_id = '00000000-0000-7000-8000-000000065203' order by seq;

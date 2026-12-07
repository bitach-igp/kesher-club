-- Source: handoff/done/T-0653-us-funding.md (steps 6 to 11). Migration org/0012: org.us_funding_quote, org.us_funding_request and the
-- insert-only org.us_funding_event.
-- case: club_app appends a quote, a request and events; a quote backs one request; an unknown event kind is refused; events cannot be updated or deleted
-- role: superuser
-- expect: ok 1
insert into org.institution (id, name, market) values ('00000000-0000-7000-8000-000000065301', 'Handoff Yeshiva', 'IL');
-- role: club_app
-- expect: ok 1
insert into org.us_funding_quote (id, institution_id, amount_minor, fee_minor, currency, arrives_on, expires_at, created_by, created_at) values ('00000000-0000-7000-8000-000000065302', '00000000-0000-7000-8000-000000065301', 100000, 100, 'USD', null, now() + interval '10 minutes', '00000000-0000-7000-8000-000000065309', now());
-- expect: ok 1
insert into org.us_funding_request (id, institution_id, idempotency_key, quote_id, holder, amount_minor, currency, reference, requested_by, created_at) values ('00000000-0000-7000-8000-000000065303', '00000000-0000-7000-8000-000000065301', 't0653-key-1', '00000000-0000-7000-8000-000000065302', 'institution', 100000, 'USD', 'KC-TEST0001', '00000000-0000-7000-8000-000000065309', now());
-- expect: ok 1
insert into org.us_funding_event (id, request_id, kind, payload, at) values ('00000000-0000-7000-8000-000000065304', '00000000-0000-7000-8000-000000065303', 'requested', '{}', now());
-- expect: ok 1
insert into org.us_funding_event (id, request_id, kind, payload, at) values ('00000000-0000-7000-8000-000000065305', '00000000-0000-7000-8000-000000065303', 'sending', '{}', now());
-- expect: rows [["requested"],["sending"]]
select kind::text from org.us_funding_event where request_id = '00000000-0000-7000-8000-000000065303' order by seq;
-- expect: error 23505 constraint=us_funding_request_quote_id_key
insert into org.us_funding_request (id, institution_id, idempotency_key, quote_id, holder, amount_minor, currency, reference, requested_by, created_at) values ('00000000-0000-7000-8000-000000065306', '00000000-0000-7000-8000-000000065301', 't0653-key-2', '00000000-0000-7000-8000-000000065302', 'institution', 100000, 'USD', 'KC-TEST0001', '00000000-0000-7000-8000-000000065309', now());
-- expect: error 23514 constraint=us_funding_event_kind_check
insert into org.us_funding_event (id, request_id, kind, payload, at) values ('00000000-0000-7000-8000-000000065307', '00000000-0000-7000-8000-000000065303', 'bogus', '{}', now());
-- expect: error 42501
update org.us_funding_event set kind = 'cancelled' where id = '00000000-0000-7000-8000-000000065304';
-- expect: error 42501
delete from org.us_funding_event where id = '00000000-0000-7000-8000-000000065304';

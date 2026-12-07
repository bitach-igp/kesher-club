-- Source: handoff/done/T-0207-inbound-rejected.md (steps 5 to 8). Migration ledger/0023: a forged webhook is kept for forensics in ops.inbound_rejected.
-- case: club_app adds a rejected delivery, the forged row holds no claim on the event id, and the rows cannot be changed or removed
-- role: club_app
-- expect: ok 1
insert into ops.inbound_rejected (id, provider, event_id, received_at, payload, market) values ('00000000-0000-7000-8000-000000020701', 'simulator', 'evt-forged', now(), '{}', 'IL');
-- expect: ok 1
insert into ops.inbound_event (provider, event_id, signature_ok, payload, market) values ('simulator', 'evt-forged', true, '{}', 'IL');
-- expect: error 42501
update ops.inbound_rejected set payload = '{}';
-- expect: error 42501
delete from ops.inbound_rejected;

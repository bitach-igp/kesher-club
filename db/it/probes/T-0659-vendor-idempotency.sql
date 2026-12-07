-- Source: handoff/done/T-0659-vendor-idempotency.md (steps 8 to 13). Migration ledger/0026: ops.vendor_idempotency, insert-only for club_app.
-- case: vendor_idempotency: insert once, a repeat key is refused, no update or delete, grants are SELECT and INSERT only
-- role: club_app
-- expect: ok 1
insert into ops.vendor_idempotency (provider, key, body_hash, result, created_at) values ('crowded', 'entity:t0659-check', 'hash-a', '{}', now());
-- role: superuser
-- expect: rows [["crowded","entity:t0659-check","hash-a","{}"]]
select provider::text, key::text, body_hash::text, result::text from ops.vendor_idempotency where provider = 'crowded' and key = 'entity:t0659-check';
-- role: club_app
-- expect: error 23505 constraint=vendor_idempotency_pkey
insert into ops.vendor_idempotency (provider, key, body_hash, result, created_at) values ('crowded', 'entity:t0659-check', 'hash-b', null, now());
-- expect: error 42501
update ops.vendor_idempotency set body_hash = 'hash-b' where key = 'entity:t0659-check';
-- expect: error 42501
delete from ops.vendor_idempotency where key = 'entity:t0659-check';
-- role: superuser
-- expect: rows [["club_app","INSERT"],["club_app","SELECT"]]
select grantee::text, privilege_type::text from information_schema.role_table_grants where table_schema = 'ops' and table_name = 'vendor_idempotency' and grantee = 'club_app' order by 2;

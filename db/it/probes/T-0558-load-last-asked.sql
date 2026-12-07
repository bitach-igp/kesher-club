-- Source: handoff/done/T-0558-load-last-asked.md (steps 6 to 11). Migration ledger/0032: ops.load_check, club_app select, insert, update; never delete.
-- case: load_check marker: insert, upsert, foreign key, no delete
-- role: superuser
-- expect: ok 1
insert into ops.transfer (id, idempotency_key, kind, to_party_id, amount_minor, currency, state, hold_releases_at, market, created_at, updated_at) values ('00000000-0000-7000-8000-000000055800', 'seed-t0558-1', 'load', '00000000-0000-7000-8000-000000055800', 100, 'USD', 'pending_hold', now() + interval '3 days', 'US', now(), now());
-- role: club_app
-- expect: ok 1
insert into ops.load_check (transfer_id, last_asked_at) values ('00000000-0000-7000-8000-000000055800', now());
-- expect: ok 1
insert into ops.load_check (transfer_id, last_asked_at) values ('00000000-0000-7000-8000-000000055800', now()) on conflict (transfer_id) do update set last_asked_at = excluded.last_asked_at;
-- expect: error 23503 constraint=load_check_transfer_id_fkey
insert into ops.load_check (transfer_id, last_asked_at) values ('00000000-0000-7000-8000-000000055899', now());
-- expect: error 42501
delete from ops.load_check;
-- role: superuser
-- expect: rows [["00000000-0000-7000-8000-000000055800","true"]]
select transfer_id::text, (last_asked_at is not null)::text as asked from ops.load_check where transfer_id = '00000000-0000-7000-8000-000000055800';

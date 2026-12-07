Task: T-1127 · Branch: claude/t-1127-auth-event-outbox · Needs: docker
Why: Migration ledger/0040 adds two insert-only tables, ops.auth_event (one row per auth event; `key` unique, type in new_device_sign_in | passkey_added, no IdP claim column) and ops.auth_event_delivery (one row per delivered event), with select and insert only for club_app. PGlite passes the tests and a throwaway Postgres 16 cluster in the cloud session applied it; the apply, the dedupe by key and the three refused writes must be seen once on a fresh postgres:16 on the PC before merge. Each statement whose success another depends on, and each deliberately failing statement, is in its own `-c` call (one `-c` is one transaction). Nothing here is a real member or device.
Steps (from repo root, PowerShell on Windows unless stated):
1. docker run --name kesher-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5433:5432 -d postgres:16
2. Start-Sleep -Seconds 8
3. do { docker exec kesher-pg pg_isready -U postgres -d club; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep -Seconds 2 } while ($true)
4. Get-Content -Raw db/roles.sql | docker exec -i kesher-pg psql -U postgres -d club -v ON_ERROR_STOP=1
5. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
6. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
7. docker exec -i kesher-pg psql -U postgres -d club -c "select count(*) as migrations, max(version) as latest from atlas_ledger.atlas_schema_revisions"
8. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into ops.auth_event (id, key, type, party_id, device_id, occurred_at) values ('00000000-0000-7000-8000-000011270001', 'new_device_sign_in:t1127:d1', 'new_device_sign_in', '00000000-0000-7000-8000-000011270009', 'd1', now()) on conflict (key) do nothing"
9. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into ops.auth_event (id, key, type, party_id, device_id, occurred_at) values ('00000000-0000-7000-8000-000011270002', 'new_device_sign_in:t1127:d1', 'new_device_sign_in', '00000000-0000-7000-8000-000011270009', 'd1', now()) on conflict (key) do nothing"
10. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into ops.auth_event_delivery (event_id, recipients, delivered_at) values ('00000000-0000-7000-8000-000011270001', 1, now())"
11. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; update ops.auth_event set device_id = 'x'"
12. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; delete from ops.auth_event_delivery"
13. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; truncate ops.auth_event"
14. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into ops.auth_event (id, key, type, party_id, device_id, occurred_at) values ('00000000-0000-7000-8000-000011270003', 'k3', 'idp_claims', '00000000-0000-7000-8000-000011270009', 'd3', now())"
15. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; select count(*) as delivered from ops.auth_event e join ops.auth_event_delivery d on d.event_id = e.id"
16. docker rm -f kesher-pg
Expected: step 3 ends with `accepting connections`. Step 5 prints `ok` for every schema, with ledger at 40 migrations. Step 6 reports no pending migrations. Step 7 prints migrations 40, latest 0040. Step 8 prints `INSERT 0 1`. Step 9 prints `INSERT 0 0` (the same key is one event). Step 10 prints `INSERT 0 1`. Steps 11 and 13 fail with `permission denied for table auth_event`; step 12 fails with `permission denied for table auth_event_delivery`. Step 14 fails with `violates check constraint "auth_event_type_check"`. Step 15 prints delivered 1.
Report back: the console output of steps 3 and 5 to 15.

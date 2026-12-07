Task: T-1127 · Branch: claude/t-1127-auth-event-outbox · Needs: docker
Why: Migration ledger/0040 adds three insert-only tables: ops.auth_event (one row per auth event; `key` unique, type in new_device_sign_in | passkey_added, no IdP claim column), ops.auth_event_delivery (one row per delivered event) and ops.auth_event_attempt (one row per failed try, primary key (event_id, attempt), next_at null = terminal). club_app gets select and insert only on all three. PGlite passes the tests and a throwaway Postgres 16 cluster in the cloud session applied it; the apply, the dedupe by key and the three refused writes must be seen once on a fresh postgres:16 on the PC before merge. Each statement whose success another depends on, and each deliberately failing statement, is in its own `-c` call (one `-c` is one transaction). Nothing here is a real member or device.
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
16. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into ops.auth_event_attempt (event_id, attempt, error_class, next_at, at) values ('00000000-0000-7000-8000-000011270001', 1, 'NotifyError', now() + interval '1 minute', now())"
17. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into ops.auth_event_attempt (event_id, attempt, error_class, next_at, at) values ('00000000-0000-7000-8000-000011270001', 1, 'NotifyError', now(), now())"
18. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into ops.auth_event_attempt (event_id, attempt, error_class, next_at, at) values ('00000000-0000-7000-8000-000011270001', 2, 'gave_up', null, now())"
19. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; update ops.auth_event_attempt set next_at = now()"
20. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; delete from ops.auth_event_attempt"
21. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; select attempt, error_class, next_at is null as terminal from ops.auth_event_attempt order by attempt"
22. docker rm -f kesher-pg
Expected: step 3 ends with `accepting connections`. Step 5 prints `ok` for every schema, with ledger at 40 migrations. Step 6 reports no pending migrations. Step 7 prints migrations 40, latest 0040. Step 8 prints `INSERT 0 1`. Step 9 prints `INSERT 0 0` (the same key is one event). Step 10 prints `INSERT 0 1`. Steps 11 and 13 fail with `permission denied for table auth_event`; step 12 fails with `permission denied for table auth_event_delivery`. Step 14 fails with `violates check constraint "auth_event_type_check"`. Step 15 prints delivered 1. Step 16 prints `INSERT 0 1`. Step 17 fails with `duplicate key value violates unique constraint "auth_event_attempt_pkey"`. Step 18 prints `INSERT 0 1`. Steps 19 and 20 fail with `permission denied for table auth_event_attempt`. Step 21 prints 2 rows: `1 | NotifyError | f` and `2 | gave_up | t`.
Report back: the console output of steps 3 and 5 to 21.

## Result
DONE 2026-12-07 (Asia/Jerusalem, desktop checker, postgres:16 on the PC, runner worktree at b63fbb98). All 22 steps matched Expected:
- Step 3: `accepting connections`. Step 5: `ok` for every schema. Step 6: no migration files to execute. Step 7: 40 migrations, latest 0040.
- 8: `INSERT 0 1`; 9: `INSERT 0 0`; 10: `INSERT 0 1`.
- 11, 13: `permission denied for table auth_event`; 12: `permission denied for table auth_event_delivery`.
- 14: `violates check constraint "auth_event_type_check"`. 15: delivered 1.
- 16: `INSERT 0 1`; 17: `duplicate key value violates unique constraint "auth_event_attempt_pkey"`; 18: `INSERT 0 1`.
- 19, 20: `permission denied for table auth_event_attempt`. 21: `1 | NotifyError | f` and `2 | gave_up | t`.
Container removed.

Task: T-1414 · Branch: feat/T-1414 · Needs: docker
Why: the cloud has no Docker: migration 0049 (`ops.notify_delivery`) must apply to a fresh Postgres 16 with the real roles, and P1 in `apps/api/src/notify/delivery-status.pg.test.ts` runs only against real Postgres 16 (two pooled connections as club_app; writer A's `ops.external_ref` insert held by a barrier while writer B's insert of the same `(provider, external_id)` waits; waiters counted by per-round `application_name` and `pg_blocking_pids`). CI's `postgres` job also runs it; this is the desktop confirmation. The file skips itself when either URL is missing, so a skipped run is a failure here.
Steps (from repo root, PowerShell on Windows unless stated):
1. pnpm.cmd install --frozen-lockfile
2. docker run --name t1414-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5433:5432 -d postgres:16
3. Start-Sleep -Seconds 8
4. docker cp db/roles.sql t1414-pg:/roles.sql
5. docker exec t1414-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -f /roles.sql
6. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
7. docker exec t1414-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -c "alter role club_app password 'ci-only-it-password'"
8. docker exec t1414-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -c "grant connect on database club to club_app"
9. docker exec t1414-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -At -c "select has_table_privilege('club_app', 'ops.notify_delivery', 'select, insert, update')"
10. docker exec t1414-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -At -c "select has_table_privilege('club_app', 'ops.notify_delivery', 'delete')"
11. docker exec t1414-pg psql -U postgres -d club -At -c "insert into ops.notify_delivery (message_ref, provider, channel, status, failure_code, occurred_at, updated_at, market) values (gen_random_uuid(), 'p', 'sms', 'failed', null, now(), now(), 'IL')"
12. docker exec t1414-pg psql -U postgres -d club -At -c "insert into ops.notify_delivery (message_ref, provider, channel, status, failure_code, occurred_at, updated_at, market) values (gen_random_uuid(), 'p', 'sms', 'sent', 'INVALID_RECIPIENT', now(), now(), 'IL')"
13. docker exec t1414-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -At -c "select count(*) from ops.notify_delivery"
14. $env:TEST_PG_URL="postgres://postgres:postgres@localhost:5433/club?sslmode=disable"; $env:TEST_PG_URL_APP="postgres://club_app:ci-only-it-password@localhost:5433/club?sslmode=disable"; pnpm.cmd --filter @zuz/api exec vitest run src/notify/delivery-status.pg.test.ts --reporter=verbose --hookTimeout=60000
15. docker rm -f t1414-pg
Expected: step 6 prints `ok` for every schema (ledger applies 0049); step 9 prints `t`; step 10 prints `f`; steps 11 and 12 each fail with `violates check constraint` (each is its own `psql -c`, so one failing insert rolls back nothing else; no `ON_ERROR_STOP` there on purpose); step 13 prints `0`; step 14 shows exactly 3 tests passed (the source pin, P1 A sent / B failed, P1 A failed / B sent), 0 skipped and 0 failed (a skip is a failure here). A fresh container per run is the safe default, though every provider and vendor id in the file is random per run.
Report back: the console output of step 6, the outputs of steps 9 to 13, and the trimmed step 14 output (test names, the summary line), the date; then step 15.

## Result
PASS (2026-12-11 01:05 Asia/Jerusalem, desktop checker, runner at main fa8a9606, Docker 29.10.1, postgres:16, container t1414-pg removed).
- Step 6: `ok` for all 9 schemas (ledger, identity, org, billing, legal, addons, notify, audit, agent); ledger applies 0049.
- Step 9: `t`. Step 10: `f`. Steps 11 and 12: each rejected with `new row for relation "notify_delivery" violates check constraint "notify_delivery_check"`. Step 13: `0`.
- Step 14: `src/notify/delivery-status.pg.test.ts` 3 passed (source pin; P1 A sent / B failed; P1 A failed / B sent), 0 skipped, 0 failed. Test Files 1 passed (1), Tests 3 passed (3).
- Step 15: container removed.

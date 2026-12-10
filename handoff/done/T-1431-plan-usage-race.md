Task: T-1431 · Branch: claude/t-1431 · Needs: docker
Why: the probe in `apps/api/src/p2p/plan-usage.pg.test.ts` runs only against real Postgres 16 as `club_app` (the app under test; the `update` grant on billing.entitlement_usage is exercised by the real role; an owner transaction holds the member's usage row so an ILS send and a USD send, which share no wallet lock, are both parked inside their posting transactions and released together): G2 exactly one of the two settles, the other fails before its money moves. PGlite is one connection and cannot show it. The file skips itself when either URL is missing, so a skipped run is a failure here.
Steps (from repo root, PowerShell on Windows unless stated; the passwords below are throwaways for this local container):
1. pnpm.cmd install --frozen-lockfile
2. docker run --name t1431-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5435:5432 -d postgres:16
3. Start-Sleep -Seconds 8
4. docker cp db/roles.sql t1431-pg:/roles.sql
5. docker exec t1431-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -f /roles.sql
6. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5435/club?sslmode=disable"
7. docker exec t1431-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -c "alter role club_app password 'ci-only-it-password'"
8. docker exec t1431-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -c "grant connect on database club to club_app"
9. $env:TEST_PG_URL="postgres://postgres:postgres@localhost:5435/club?sslmode=disable"; $env:TEST_PG_URL_APP="postgres://club_app:ci-only-it-password@localhost:5435/club?sslmode=disable"; pnpm.cmd --filter @zuz/api exec vitest run src/p2p/plan-usage.pg.test.ts --reporter=verbose --hookTimeout=60000
10. docker rm -f t1431-pg
Expected: step 6 prints `ok` for every schema; step 9 shows exactly 1 test passed (G2), 0 skipped and 0 failed (a skip is a failure here). A fresh container per run is the safe default, though every party, plan and key in the file is random per run.
Report back: the console output of step 6 and the trimmed step 9 output (test name, the summary line), the date; then step 10.

## Result
PASS (2026-12-10, desktop checker, runner at main 638ab0c6, Docker 29.10.1, postgres:16, container t1431-pg removed).
- Step 6: `ok` for all 9 schemas (ledger, identity, org, billing, legal, addons, notify, audit, agent), migrating to version 0048.
- Step 9: `src/p2p/plan-usage.pg.test.ts > G2 two sends in two currencies, forced to overlap: exactly one settles, the other fails before its money moves` passed. Test Files 1 passed (1), Tests 1 passed (1), 0 skipped, 0 failed.

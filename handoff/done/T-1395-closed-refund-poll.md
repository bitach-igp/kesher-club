Task: T-1395 · Branch: claude/t-1395 · Needs: docker
Why: the probes in `apps/api/src/wallet/load-closed-refund.pg.test.ts` run only against real Postgres 16 (two pooled connections as club_app, row-lock barriers on the refund's `ops.transfer` row): P1 the vendor's refusal against the sweep's 24-hour `REFUND_UNCONFIRMED` case (the case must wait on the refund row and open nothing), P2 the other order (the refusal brings the case to its code, keeping `was`), P3 five rounds of each order with no deadlock or lock timeout. PGlite is one connection. CI's `postgres` job also runs it; this is the desktop confirmation. The file skips itself when either URL is missing, so a skipped run is a failure here.
Steps (from repo root, PowerShell on Windows unless stated):
1. pnpm.cmd install --frozen-lockfile
2. docker run --name t1395-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5433:5432 -d postgres:16
3. Start-Sleep -Seconds 8
4. docker cp db/roles.sql t1395-pg:/roles.sql
5. docker exec t1395-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -f /roles.sql
6. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
7. docker exec t1395-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -c "alter role club_app password 'ci-only-it-password'"
8. docker exec t1395-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -c "grant connect on database club to club_app"
9. $env:TEST_PG_URL="postgres://postgres:postgres@localhost:5433/club?sslmode=disable"; $env:TEST_PG_URL_APP="postgres://club_app:ci-only-it-password@localhost:5433/club?sslmode=disable"; pnpm.cmd --filter @zuz/api exec vitest run src/wallet/load-closed-refund.pg.test.ts --reporter=verbose --hookTimeout=60000
10. docker rm -f t1395-pg
Expected: step 6 prints `ok` for every schema; step 9 shows exactly 3 tests passed (P1, P2, P3), 0 skipped and 0 failed (a skip is a failure here). A fresh container per run is the safe default, though every party and key in the file is random per run.
Report back: the console output of step 6 and the trimmed step 9 output (test names, the summary line), the date; then step 10.

## Result
PASS, 2026-12-10 (Asia/Jerusalem), runner worktree at claude/t-1395 4ec50e76, docker 29.10.1, postgres:16.
- Step 6 (`db/migrate.mjs --docker`): `ok` for ledger, identity, org, billing, legal, addons, notify, audit, agent.
- Step 9 (`load-closed-refund.pg.test.ts`, verbose): Test Files 1 passed (1); Tests 3 passed (3), 0 skipped, 0 failed (P1, P2, P3). Duration 5.19s.
- Step 10: container t1395-pg removed.

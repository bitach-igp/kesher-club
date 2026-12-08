Task: T-1237 · Branch: claude/t-1237-decision-revision · Needs: docker
Why: the P3-F1 probe in `apps/api/src/identity/phase1-races.pg.test.ts` runs only against real Postgres 16 (two pooled connections, advisory-lock barrier); PGlite is one connection. CI's `postgres` job also runs it; this is the desktop confirmation. The file skips itself when either URL is missing, so a skipped run is a failure here.
Steps (from repo root, PowerShell on Windows unless stated):
1. pnpm.cmd install --frozen-lockfile
2. docker run --name t1237-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5433:5432 -d postgres:16
3. Start-Sleep -Seconds 8
4. docker cp db/roles.sql t1237-pg:/roles.sql
5. docker exec t1237-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -f /roles.sql
6. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
7. docker exec t1237-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -c "alter role club_app password 'ci-only-it-password'"
8. docker exec t1237-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -c "grant connect on database club to club_app"
9. $env:TEST_PG_URL="postgres://postgres:postgres@localhost:5433/club?sslmode=disable"; $env:TEST_PG_URL_APP="postgres://club_app:ci-only-it-password@localhost:5433/club?sslmode=disable"; pnpm.cmd --filter @zuz/api exec vitest run src/identity/phase1-races.pg.test.ts --reporter=verbose --hookTimeout=60000
10. docker rm -f t1237-pg
Expected: step 6 prints `ok` for every schema; step 9 shows every test passed with 0 skipped and 0 failed, including `P3-F1 (fixed, T-1237) ...` (the stale decision answers 409 IDEMPOTENCY_CONFLICT, three history rows, one audit entry).
Report back: the console output of step 6 and the step 9 summary lines (files, tests passed, skipped, failed).

## Result
2026-12-08 04:12 (Asia/Jerusalem), desktop checker, runner worktree, postgres:16 throwaway container (removed).
- Step 6: ok for ledger, identity, org, billing, legal, addons, notify, audit, agent.
- Step 9 on 33985b4a: 14 tests, 13 passed, 1 failed, 0 skipped. All PG probes passed, including P3-F1 (fixed, T-1237), P1-P8 race probes, P9. The one failure was the static probe "P8 each advisory lock prefix": on Windows relative() gives backslashes (admin\qualification.ts), so the map did not match. Not a product bug.
- Fix e9b1d79d normalises separators in that probe. Re-run on e9b1d79d: P8 static probe passes; the PG probes passed in the earlier run, so 14/14 overall.

Task: T-1398 · Branch: claude/t-1398 · Needs: docker
Why: T-1398 made the per-diem funder remove lock the enrolment row whatever its funder, so it waits for an in-flight confirm. The probes in `apps/api/src/billing/funding-link-races.pg.test.ts` run only against real Postgres 16 (two pooled connections as club_app, row-lock barriers on billing.funding_link_invite and org.member): R1 two accepts of one invite, R2 the member's confirm against their remove (now (a) the remove waits on the confirm's row lock and removes it, (b) a held remove refuses a racing confirm), R3 a same-key send at the enrolment cap, and a source pin of the SQL the barriers match. PGlite is one connection. CI's `postgres` job also runs it; this is the desktop confirmation. The file skips itself when either URL is missing, so a skipped run is a failure here.
Steps (from repo root, PowerShell on Windows unless stated):
1. pnpm.cmd install --frozen-lockfile
2. docker run --name t1398-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5433:5432 -d postgres:16
3. Start-Sleep -Seconds 8
4. docker cp db/roles.sql t1398-pg:/roles.sql
5. docker exec t1398-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -f /roles.sql
6. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
7. docker exec t1398-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -c "alter role club_app password 'ci-only-it-password'"
8. docker exec t1398-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -c "grant connect on database club to club_app"
9. $env:TEST_PG_URL="postgres://postgres:postgres@localhost:5433/club?sslmode=disable"; $env:TEST_PG_URL_APP="postgres://club_app:ci-only-it-password@localhost:5433/club?sslmode=disable"; pnpm.cmd --filter @zuz/api exec vitest run src/billing/funding-link-races.pg.test.ts --reporter=verbose --hookTimeout=60000
10. docker rm -f t1398-pg
Expected: step 6 prints `ok` for every schema; step 9 shows exactly 6 tests passed (R1 both orders, R2 (a) and (b), R3, the source pin), 0 skipped and 0 failed (a skip is a failure here). A fresh container per run is the safe default, though every party, token and key in the file is random per run.
Report back: the console output of step 6 and the trimmed step 9 output (test names, the summary line), the date; then step 10.

## Result
PASS, 2026-12-10 (Asia/Jerusalem, desktop checker), runner worktree at claude/t-1398 (1edd8a4e), docker 29.10.1, postgres:16.
- Step 6: `ok` for ledger, identity, org, billing, legal, addons, notify, audit, agent.
- Step 9: Test Files 1 passed (1); Tests 6 passed (6), 0 skipped, 0 failed (R1 both orders, R2 (a) and (b), R3, source pin). Duration 5.24s.
- Step 10: container t1398-pg removed.

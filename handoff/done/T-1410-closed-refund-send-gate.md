Task: T-1410 · Branch: claude/t-1410 · Needs: docker
Why: the probes in `apps/api/src/wallet/load-closed-return.pg.test.ts` run only against real Postgres 16 (two pooled connections as club_app, row-lock barriers on the closed-load refund's and the load's `ops.transfer` rows): P1 the refund's gated `submit` held while a vendor return's `cancelUnsent` waits on the refund row (the refund is sent once, `:closed` kept), P2 the other order (the return's cancel held, the refund's `submit` loses to `refund_cancelled`, `:closed` reversed once, no vendor refund), P3 and P4 ten forced rounds of each order with no deadlock or lock timeout, P5 both orders ran. PGlite is one connection. CI's `postgres` job also runs it; this is the desktop confirmation. The file skips its Postgres tests when either URL is missing, so a skipped run is a failure here.
Steps (from repo root, PowerShell on Windows unless stated):
1. pnpm.cmd install --frozen-lockfile
2. docker run --name t1410-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5433:5432 -d postgres:16
3. Start-Sleep -Seconds 8
4. docker cp db/roles.sql t1410-pg:/roles.sql
5. docker exec t1410-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -f /roles.sql
6. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
7. docker exec t1410-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -c "alter role club_app password 'ci-only-it-password'"
8. docker exec t1410-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -c "grant connect on database club to club_app"
9. $env:TEST_PG_URL="postgres://postgres:postgres@localhost:5433/club?sslmode=disable"; $env:TEST_PG_URL_APP="postgres://club_app:ci-only-it-password@localhost:5433/club?sslmode=disable"; pnpm.cmd --filter @zuz/api exec vitest run src/wallet/load-closed-return.pg.test.ts --reporter=verbose --hookTimeout=60000
10. docker rm -f t1410-pg
Expected: step 6 prints `ok` for every schema; step 9 shows exactly 6 tests passed (S0, P1, P2, P3, P4, P5), 0 skipped and 0 failed (a skip is a failure here: 1 passed and 5 skipped means a URL was missing) and a `T-1410 rounds: 11 send-first, 11 return-first` line. A fresh container per run is the safe default, though every party and key in the file is random per run.
Report back: the console output of step 6 and the trimmed step 9 output (test names, the `T-1410 rounds:` line, the summary line), the date; then step 10.

## Result

PASS, 2026-12-10 (Asia/Jerusalem, ~21:07), runner worktree at main 506aded3, Docker 29.10.1, postgres:16, fresh container removed afterwards.

- Migrations (`node db/migrate.mjs --docker`): `ok` for ledger, identity, org, billing, legal, addons, notify, audit, agent.
- `load-closed-return.pg.test.ts`: 6 passed (S0, P1, P2, P3, P4, P5), 0 skipped, 0 failed; line `T-1410 rounds: 11 send-first, 11 return-first`.
- Run with `node node_modules/vitest/vitest.mjs` from apps/api (pnpm.cmd does not resolve in detached processes); same test file and env vars as the request.

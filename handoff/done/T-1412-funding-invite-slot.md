Task: T-1412 · Branch: claude/t-1412 · Needs: docker
Why: the probes in `apps/api/src/billing/funding-link-invite-slot.pg.test.ts` run only against real Postgres 16 (two pooled connections as club_app, a barrier after the insert and an advisory-lock wait on the sender): L1 a same-key double send at the last minute slot, L2 the replay spends no slot, L3 two different-key sends at the last slot. PGlite is one connection. CI's `postgres` job also runs it; this is the desktop confirmation. The file skips itself when either URL is missing, so a skipped run is a failure here.
Steps (from repo root, PowerShell on Windows unless stated):
1. pnpm.cmd install --frozen-lockfile
2. docker run --name t1412-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5433:5432 -d postgres:16
3. Start-Sleep -Seconds 8
4. docker cp db/roles.sql t1412-pg:/roles.sql
5. docker exec t1412-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -f /roles.sql
6. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
7. docker exec t1412-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -c "alter role club_app password 'ci-only-it-password'"
8. docker exec t1412-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -c "grant connect on database club to club_app"
9. $env:TEST_PG_URL="postgres://postgres:postgres@localhost:5433/club?sslmode=disable"; $env:TEST_PG_URL_APP="postgres://club_app:ci-only-it-password@localhost:5433/club?sslmode=disable"; pnpm.cmd --filter @zuz/api exec vitest run src/billing/funding-link-invite-slot.pg.test.ts --reporter=verbose --hookTimeout=60000
10. docker rm -f t1412-pg
Expected: step 6 prints `ok` for every schema; step 9 shows exactly 3 tests passed (L1, L2, L3), 0 skipped and 0 failed (a skip is a failure here). A fresh container per run is the safe default, though every party, token and key in the file is random per run.
Report back: the console output of step 6 and the trimmed step 9 output (test names, the summary line), the date; then step 10.

## Result

PASS, 2026-12-10 (Asia/Jerusalem, ~21:07), runner worktree at main 506aded3, Docker 29.10.1, postgres:16, fresh container removed afterwards.

- Migrations (`node db/migrate.mjs --docker`): `ok` for ledger, identity, org, billing, legal, addons, notify, audit, agent.
- `funding-link-invite-slot.pg.test.ts`: 3 passed (L1, L2, L3), 0 skipped, 0 failed.
- Run with `node node_modules/vitest/vitest.mjs` from apps/api (pnpm.cmd does not resolve in detached processes); same test file and env vars as the request.

Task: T-1429 · Branch: claude/t-1429 · Needs: docker
Why: the probes in `apps/api/src/billing/entitlement-counter.pg.test.ts` run only against real Postgres 16 (two pooled connections as club_app parked on the usage row's lock by an owner transaction, and an EntitlementService as club_jit): G1 two overlapping consumes of 40 at 40 of 100 under distinct keys, G2 two consumes under one key, G3 consume, a refusal and giveBack as club_jit (no privilege error). `src/cards/jit.pg.test.ts` (9 tests: the privilege matrix, an authorisation as club_jit, an unknown card and six forbidden statements) runs in the same vitest invocation as a pin. PGlite is one connection and shows neither. Both files skip themselves when any of the three URLs is missing, so a skipped run is a failure here.
Steps (from repo root, PowerShell on Windows unless stated; the passwords below are throwaways for this local container):
1. pnpm.cmd install --frozen-lockfile
2. docker run --name t1429-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5434:5432 -d postgres:16
3. Start-Sleep -Seconds 8
4. docker cp db/roles.sql t1429-pg:/roles.sql
5. docker exec t1429-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -f /roles.sql
6. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5434/club?sslmode=disable"
7. docker exec t1429-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -c "alter role club_app password 'ci-only-it-password'"
8. docker exec t1429-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -c "alter role club_jit password 'ci-only-jit-password'"
9. docker exec t1429-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -c "grant connect on database club to club_app"
10. docker exec t1429-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -c "grant connect on database club to club_jit"
11. $env:TEST_PG_URL="postgres://postgres:postgres@localhost:5434/club?sslmode=disable"; $env:TEST_PG_URL_APP="postgres://club_app:ci-only-it-password@localhost:5434/club?sslmode=disable"; $env:TEST_PG_JIT_URL="postgres://club_jit:ci-only-jit-password@localhost:5434/club?sslmode=disable"; pnpm.cmd --filter @zuz/api exec vitest run src/billing/entitlement-counter.pg.test.ts src/cards/jit.pg.test.ts --reporter=verbose --hookTimeout=60000
12. docker rm -f t1429-pg
Expected: step 6 prints `ok` for every schema; step 11 shows exactly 12 tests passed (G1, G2, G3 and the nine `jit.pg.test.ts` tests: the privilege matrix, an authorisation as club_jit, an unknown card, and the six statements club_jit is refused with 42501), 0 skipped and 0 failed (a skip is a failure here). A fresh container per run is the safe default, though every plan, party and key in the files is random per run.
Report back: the console output of step 6 and the trimmed step 11 output (test names, the summary line), the date; then step 12.

## Result
PASS, 2026-12-10 23:05 (Asia/Jerusalem). Runner at main 1f11020f, Docker 29.10.1, postgres:16 (container t1429-pg, removed after).
- Step 6 migrate: `ok` for ledger, identity, org, billing, legal, addons, notify, audit, agent (9 schemas).
- Step 11 (run via `node node_modules/vitest/vitest.mjs` from apps/api): Test Files 2 passed (2), Tests 12 passed (12), 0 skipped, 0 failed.
  - entitlement-counter.pg.test.ts: G1 (exactly one passes, used 80), G2 (one row, +30, neither throws), G3 (as club_jit, consume/refusal/giveBack, no privilege error).
  - jit.pg.test.ts: privilege matrix, authorisation as club_jit with replay, unknown card, and six 42501 refusals.
- Step 12: container removed.

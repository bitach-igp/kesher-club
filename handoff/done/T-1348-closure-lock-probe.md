Task: T-1348 · Branch: claude/t-1348 · Needs: docker
Why: the probe in `apps/api/src/wallet/closure-lock.pg.test.ts` runs only against real Postgres 16 (two pooled connections as club_app, row-lock barriers on identity.user_account); PGlite is one connection. CI's `postgres` job also runs it; this is the desktop confirmation. The file skips itself when either URL is missing, so a skipped run is a failure here.
Steps (from repo root, PowerShell on Windows unless stated):
1. pnpm.cmd install --frozen-lockfile
2. docker run --name t1348-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5433:5432 -d postgres:16
3. Start-Sleep -Seconds 8
4. docker cp db/roles.sql t1348-pg:/roles.sql
5. docker exec t1348-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -f /roles.sql
6. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
7. docker exec t1348-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -c "alter role club_app password 'ci-only-it-password'"
8. docker exec t1348-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -c "grant connect on database club to club_app"
9. $env:TEST_PG_URL="postgres://postgres:postgres@localhost:5433/club?sslmode=disable"; $env:TEST_PG_URL_APP="postgres://club_app:ci-only-it-password@localhost:5433/club?sslmode=disable"; pnpm.cmd --filter @zuz/api exec vitest run src/wallet/closure-lock.pg.test.ts --reporter=verbose --hookTimeout=60000
10. docker rm -f t1348-pg
Expected: step 6 prints `ok` for every schema; step 9 shows every test passed with 0 skipped and 0 failed, and prints the line `T-1348 rounds: <n> closed-first, <m> claim-first` (n + m = 20).
Report back: the console output of step 6 and the trimmed step 9 output (test names, the summary lines, the `T-1348 rounds:` line), the date; then step 10.

## Blocked
2026-12-09 (desktop checker, Windows, Docker 29.10.1, postgres:16). Steps 1-8 fine (step 6: `ok` for every schema). Step 9 FAILED, 0 skipped, 4 failed, `T-1348 rounds: 0 closed-first, 0 claim-first`.
- First run @ 2ecd7127: all 4 tests: `PII value could not be opened: unknown version`. Cause: the fixture seeded `identity.user_account.phone_sealed` with `randomBytes(40)`. Fixed in one commit, df083d66 (seal the phone under `identity.user_account.phone`, index via `pii.index`).
- Re-run @ df083d66: (a) `Per-diem accounts are not available for this member yet` (119 ms); (b) `fewer than 2 backend(s) waiting on a lock for %identity.user_account%for share%` (5.1 s); (c) both orders `expected 'rejected' to be 'fulfilled'`.
- Not fixed here (card: a failing probe is a finding / fixture work for the card's builder, not a desktop-checker patch). Likely the seeded member/enrolment does not meet the per-diem eligibility gate (`MemberAccountService`) on real Postgres, so the credit/open never reaches the lock.
Container removed.

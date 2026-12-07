Task: T-1131 · Branch: claude/t-1131-sso-lock-order · Needs: docker
Why: the SSO link lock-order fix (subject and party advisory locks first, then the audit chain lock) must hold on real Postgres 16 under many connections; PGlite is one connection and cannot show a 40P01. CI's pg suite also runs it (`*.pg.test.ts`); this is the desktop confirmation the card asks for.
Steps (from repo root, PowerShell on Windows unless stated):
1. docker run --name t1131-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5433:5432 -d postgres:16
2. Start-Sleep -Seconds 8
3. Get-Content -Raw db/roles.sql | docker exec -i t1131-pg psql -U postgres -d club -v ON_ERROR_STOP=1
4. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
5. $env:TEST_PG_URL="postgres://postgres:postgres@localhost:5433/club?sslmode=disable"; pnpm.cmd --filter @zuz/api exec vitest run src/institutions/staff-sso-lock.pg.test.ts --reporter=verbose
6. docker rm -f t1131-pg
Expected: step 4 prints `ok` for every schema; step 5 shows 2 passed, 0 skipped, and prints one line `T-1131 audit chain lock hold (ms) ...`.
Report back: the console output of steps 4 and 5 (including the hold-time line).

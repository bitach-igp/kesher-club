Task: T-1237 · Branch: claude/t-1237-decision-revision · Needs: docker
Why: the P3-F1 probe in `apps/api/src/identity/phase1-races.pg.test.ts` runs only against real Postgres 16 (two pooled connections, advisory-lock barrier), which the cloud does not have.
Steps (from repo root, PowerShell on Windows unless stated; `$TEST_PG_URL` is the superuser URL of a throwaway Postgres 16 with the repo's migrations applied and `$TEST_PG_URL_APP` the `club_app` URL, as in the T-1204 handoff):
1. pnpm install --frozen-lockfile
2. cd apps/api; $env:TEST_PG_URL = "<superuser URL>"; $env:TEST_PG_URL_APP = "<club_app URL>"; npx vitest run src/identity/phase1-races.pg.test.ts --hookTimeout=60000
Expected: the whole file passes with no expected failures, including `P3-F1 (fixed, T-1237) ...` (the stale decision answers 409 IDEMPOTENCY_CONFLICT, three history rows, one audit entry).
Report back: the vitest summary lines (files, tests passed, skipped, failed), trimmed.

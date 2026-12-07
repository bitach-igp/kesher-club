Task: T-1198 · Branch: claude/t-1198-fx-rate-provider · Needs: docker
Why: Migration ledger/0040 adds the nullable column ops.fx_rate.provider (the provider that fed a port rate; null on a manual rate and on rows written before it); the cloud has only PGlite, so the column and the club_app grants need a real Postgres 16. No constraint is added and nothing is deleted. Each statement is its own psql -c (one -c is one transaction).
Steps (from repo root, PowerShell on Windows unless stated):
1. docker run --name kesher-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5433:5432 -d postgres:16
2. Start-Sleep -Seconds 8
3. Get-Content -Raw db/roles.sql | docker exec -i kesher-pg psql -U postgres -d club -v ON_ERROR_STOP=1
4. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
5. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
6. docker exec -i kesher-pg psql -U postgres -d club -c "select count(*) as migrations, max(version) as latest from atlas_ledger.atlas_schema_revisions"
7. docker exec -i kesher-pg psql -U postgres -d club -c "select column_name, data_type, is_nullable, column_default from information_schema.columns where table_schema = 'ops' and table_name = 'fx_rate' and column_name = 'provider'"
8. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into ops.fx_rate (id, pair, version, mid_scaled, source, status, valid_from, valid_until, proposed_by, activated_at) values ('00000000-0000-7000-8000-000001198001', 'USD/ILS', 1, 3710000, 'port', 'active', now(), now() + interval '15 minutes', 'worker', now())"
9. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; update ops.fx_rate set status = 'superseded', superseded_at = now() where id = '00000000-0000-7000-8000-000001198001'"
10. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into ops.fx_rate (id, pair, version, mid_scaled, source, status, valid_from, valid_until, proposed_by, activated_at, provider) values ('00000000-0000-7000-8000-000001198002', 'USD/ILS', 2, 3780000, 'port', 'active', now(), now() + interval '15 minutes', 'worker', now(), 'currencycloud')"
11. docker exec -i kesher-pg psql -U postgres -d club -c "select version, source, provider, provider is null as provider_null from ops.fx_rate order by version"
Expected: step 4 shows ok for every schema; step 5 is a no-op; step 6 shows the ledger revisions applied (latest 0040); step 7 shows one row: provider, text, YES, no default; step 8 inserts a row with no provider (INSERT 0 1, the shape of a row written before the migration); step 9 as club_app updates it (UPDATE 1: the status step-down still works); step 10 inserts a provider-fed row (INSERT 0 1); step 11 shows version 1 with provider null and version 2 with provider currencycloud. Re-running step 5 changes nothing.
Report back: the output of steps 6 to 11 (trimmed) and the date. Then docker rm -f kesher-pg.

## Result
DONE 2026-12-07 (Asia/Jerusalem, desktop checker, postgres:16 on the PC, runner worktree at 21373695).
- Step 4: `ok` for all nine schemas; step 5 a no-op ("No migration files to execute").
- Step 6: ledger migrations 40, latest 0040.
- Step 7: `provider | text | YES | (no default)`.
- Step 8: `INSERT 0 1`; step 9 as club_app: `UPDATE 1`; step 10: `INSERT 0 1`.
- Step 11: version 1 provider null (t); version 2 provider currencycloud (f).
No result differed from expected. Container removed.

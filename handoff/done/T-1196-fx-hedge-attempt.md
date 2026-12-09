Task: T-1196 · Branch: claude/t-1196-fx-hedge-router · Needs: docker
Why: Migration ledger/0041 adds the insert-only table ops.fx_hedge_attempt (the provider a conversion's vendor leg is pinned to, one row per attempt, at most two); the cloud has only PGlite, so the grants and constraints need a real Postgres 16. club_app gets select and insert only. Each statement is its own psql -c (one -c is one transaction), and steps 10 to 15 are EXPECTED to be refused. No step deletes anything outside the throwaway container.
Steps (from repo root, PowerShell on Windows unless stated):
1. docker run --name kesher-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5433:5432 -d postgres:16
2. Start-Sleep -Seconds 8
3. Get-Content -Raw db/roles.sql | docker exec -i kesher-pg psql -U postgres -d club -v ON_ERROR_STOP=1
4. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
5. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
6. docker exec -i kesher-pg psql -U postgres -d club -c "select count(*) as migrations, max(version) as latest from atlas_ledger.atlas_schema_revisions"
7. docker exec -i kesher-pg psql -U postgres -d club -c "select to_regclass('ops.fx_hedge_attempt') as t"
8. docker exec -i kesher-pg psql -U postgres -d club -c "insert into ops.transfer (id, idempotency_key, kind, from_party_id, to_party_id, amount_minor, currency, state, market, created_at, updated_at) values ('00000000-0000-7000-8000-000001196001', 'fx-hedge-probe-1', 'fx', '00000000-0000-7000-8000-000001196901', '00000000-0000-7000-8000-000001196901', 1000, 'USD', 'submitted', 'IL', now(), now())"
9. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into ops.fx_hedge_attempt (id, transfer_id, attempt, provider, created_at) values ('00000000-0000-7000-8000-000001196101', '00000000-0000-7000-8000-000001196001', 1, 'simulator', now())"
9a. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('fx_hedge_attempt', '00000000-0000-7000-8000-000001196101', 'simulator', 'simulator:fxq_000001')"
10. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into ops.fx_hedge_attempt (id, transfer_id, attempt, provider, created_at) values ('00000000-0000-7000-8000-000001196102', '00000000-0000-7000-8000-000001196001', 1, 'simulator', now())"
11. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into ops.fx_hedge_attempt (id, transfer_id, attempt, provider, created_at) values ('00000000-0000-7000-8000-000001196103', '00000000-0000-7000-8000-000001196001', 3, 'simulator', now())"
12. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into ops.fx_hedge_attempt (id, transfer_id, attempt, provider, created_at) values ('00000000-0000-7000-8000-000001196104', '00000000-0000-7000-8000-000001196999', 2, 'simulator', now())"
13. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; update ops.fx_hedge_attempt set provider = 'x' where id = '00000000-0000-7000-8000-000001196101'"
14. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; delete from ops.fx_hedge_attempt where id = '00000000-0000-7000-8000-000001196101'"
15. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; truncate ops.fx_hedge_attempt"
16. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into ops.fx_hedge_attempt (id, transfer_id, attempt, provider, created_at) values ('00000000-0000-7000-8000-000001196105', '00000000-0000-7000-8000-000001196001', 2, 'simulator', now())"
17. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; select attempt, provider from ops.fx_hedge_attempt order by attempt"
Expected: step 6 shows the ledger revisions applied (latest 0041); step 7 shows ops.fx_hedge_attempt; step 8 inserts the probe transfer as postgres (INSERT 0 1); steps 9 and 9a insert as club_app (INSERT 0 1 each); step 10 (a second attempt 1 for the same transfer) fails with a unique violation (fx_hedge_attempt_transfer_id_attempt_key); step 11 (attempt 3) fails with a check violation (fx_hedge_attempt_attempt_check); step 12 (a transfer_id that does not exist) fails with a foreign-key violation (fx_hedge_attempt_transfer_id_fkey); steps 13, 14 and 15 (update, delete, truncate as club_app) fail with permission denied for table fx_hedge_attempt; step 16 (attempt 2 for the same transfer) inserts (INSERT 0 1); step 17 shows two rows, (1, simulator) and (2, simulator). Re-running step 5 changes nothing.
Report back: the output of steps 6 to 17 (trimmed), the date, and whether any refusal differed from the expected one. Then docker rm -f kesher-pg.

## Result

Outcome: PASSED (run by the desktop checker on postgres:16 in Docker, runner worktree; the request was already merged to main, so this result is recorded afterwards, from the checker log).

- Ledger 0041 ops.fx_hedge_attempt applied; re-run a no-op.
- Steps 6-17 all matched: unique, check and FK refusals; update/delete/truncate permission denied; final rows (1,simulator),(2,simulator).
- Run on main 8e364ae9.

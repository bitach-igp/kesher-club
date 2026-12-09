Task: T-1236 · Branch: claude/t-1236-fx-sweep-index · Needs: docker
Why: Migration ledger/0042 builds the partial index ops.transfer_fx_sweep_idx CONCURRENTLY (file opts out of Atlas's transaction with `-- atlas:txmode none`) for the FX sweep and repair scans; the cloud has only PGlite, so the real apply, the index validity and the Postgres 16 plans need a real Postgres 16. No data is deleted. Each statement is its own psql -c (one -c is one transaction).
Steps (from repo root, PowerShell on Windows unless stated):
0. $OutputEncoding = New-Object System.Text.UTF8Encoding $false   (so step 3's pipe sends no byte-order mark; T-0684's first run failed at step 4 without it)
1. docker run --name kesher-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5433:5432 -d postgres:16
2. Start-Sleep -Seconds 8
3. Get-Content -Raw db/roles.sql | docker exec -i kesher-pg psql -U postgres -d club -v ON_ERROR_STOP=1
4. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
5. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
6. docker exec -i kesher-pg psql -U postgres -d club -c "select i.indexrelid::regclass as idx, i.indisvalid, pg_get_indexdef(i.indexrelid) from pg_index i where i.indexrelid = 'ops.transfer_fx_sweep_idx'::regclass"
7. docker exec -i kesher-pg psql -U postgres -d club -c "insert into ops.transfer (id, idempotency_key, kind, amount_minor, currency, state, market, created_at, updated_at) select gen_random_uuid(), 'idx-' || g, case when g % 10 = 0 then 'fx' else 'p2p' end, 100, 'USD', case g % 3 when 0 then 'failed' when 1 then 'settled' else 'submitted' end, 'IL', now() - make_interval(mins => g), now() - make_interval(mins => g) from generate_series(1, 50000) g"
8. docker exec -i kesher-pg psql -U postgres -d club -c "analyze ops.transfer"
9. docker exec -i kesher-pg psql -U postgres -d club -c "explain select id from ops.transfer where kind = 'fx' and state = 'submitted' and updated_at <= now() - interval '330 seconds' order by updated_at limit 100"
9a. docker exec -i kesher-pg psql -U postgres -d club -c "explain select t.id from ops.transfer t where t.kind = 'fx' and t.state = 'submitted' and t.updated_at <= now() - interval '330 seconds' and (not exists (select 1 from ops.fx_hedge_attempt a where a.transfer_id = t.id) or exists (select 1 from ledger.journal j where j.idempotency_key = t.idempotency_key || ':settle')) order by t.updated_at limit 100"   (voidStale exactly as on main after T-1233, apps/api/src/fx/service.ts, with $1 and $2 filled in; step 9 is the pre-T-1233 form the card listed)
10. docker exec -i kesher-pg psql -U postgres -d club -c "explain select id from ops.transfer where kind = 'fx' and state = 'submitted' and updated_at <= now() - interval '330 seconds' and not exists (select 1 from ops.fx_hedge_attempt a where a.transfer_id = ops.transfer.id) order by updated_at limit 100"
11. docker exec -i kesher-pg psql -U postgres -d club -c "explain select t.id from ops.transfer t where t.kind = 'fx' and t.state = 'submitted' and t.updated_at <= now() - interval '330 seconds' and exists (select 1 from ops.fx_hedge_attempt a where a.transfer_id = t.id) and t.id > '00000000-0000-0000-0000-000000000000' order by t.id limit 20"
12. docker exec -i kesher-pg psql -U postgres -d club -c "explain select t.id from ops.transfer t where t.kind = 'fx' and t.state = 'failed' and t.updated_at > now() - interval '24 hours' and exists (select 1 from ledger.journal j where j.idempotency_key = t.idempotency_key || ':reserve') and not exists (select 1 from ledger.journal j where j.idempotency_key in (t.idempotency_key || ':unreserve', t.idempotency_key || ':settle')) order by t.updated_at limit 100"
13. docker exec -i kesher-pg psql -U postgres -d club -c "select grantee, privilege_type from information_schema.role_table_grants where grantee = 'club_app' and table_schema = 'ops' and table_name = 'transfer' order by 2"
14. docker rm -f kesher-pg
Expected: step 4 applies the new ledger version with `ok` for all nine schemas and Atlas accepts `atlas.sum` (it would refuse a CONCURRENTLY statement inside its transaction, so success also proves the txmode directive took effect); step 5 has nothing to apply; step 6 shows one valid (indisvalid = t) partial btree index on (state, updated_at) with the predicate `WHERE ((kind = 'fx'::text) AND (state = ANY (ARRAY['submitted'::text, 'failed'::text])))`; steps 9, 9a, 10 and 12 each name `transfer_fx_sweep_idx` (an Index Scan or a Bitmap Index Scan on it); step 11 (ordered by id, limit 20, with ops.fx_hedge_attempt empty and unanalysed) may name either `transfer_fx_sweep_idx` or `transfer_pkey`, and both are a pass; none of 9-12 (with 9a) shows `Seq Scan on transfer`; step 13 is unchanged by this migration (select, insert, update, as 0003 granted). If a plan in 9-12 (or 9a) picks a sequential scan, rerun that step with `set enable_seqscan = off;` prefixed in the same -c, report both plans, and the card's builder decides (a Seq Scan at 50 000 rows with this predicate would mean the index is wrong for that scan).
Report back: the output of steps 4 to 13, with 9a (trimmed), the date, and any difference from the expected. Then step 14.

## Result

Outcome: PASSED (run by the desktop checker on postgres:16 in Docker, runner worktree; the request was already merged to main, so this result is recorded afterwards, from the checker log).

- Ledger 0042 migrate ok, re-run no-op; index valid (indisvalid t, predicate as expected).
- Steps 9/9a/10/12 use transfer_fx_sweep_idx (index or bitmap scan), step 11 bitmap on it; no Seq Scan on transfer.
- Grants select/insert/update. All matched.

Task: T-1205 · Branch: claude/t-1205-revoke-public-execute · Needs: docker
Why: Production migrates as `club_migrator`, not as a superuser; CI's `postgres` job migrates as the superuser `postgres`, so only a real Postgres 16 migrated AS `club_migrator` proves that ledger/0043 (default privileges for `club_migrator` and for the migrating role, revoke on the ledger/ops functions) and org/0015 (revoke on the org functions, `org.balance_band(bigint)` to `club_app`) apply under the production role and leave no function executable by PUBLIC. Nothing is deleted outside the throwaway container. Each check is its own psql -c (one -c is one transaction); the password below is a throwaway set in these steps, never a real secret.
Steps (from repo root, PowerShell on Windows unless stated):
0. $OutputEncoding = New-Object System.Text.UTF8Encoding $false   (so step 3's pipe sends no byte-order mark)
1. docker run --name kesher-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5433:5432 -d postgres:16
2. Start-Sleep -Seconds 8
3. Get-Content -Raw db/roles.sql | docker exec -i kesher-pg psql -U postgres -d club -v ON_ERROR_STOP=1
4. docker exec -i kesher-pg psql -U postgres -d club -c "alter role club_migrator password 'ci-only-handoff'"
5. docker exec -i kesher-pg psql -U postgres -d club -c "grant connect, create on database club to club_migrator, club_app, club_jit, club_readonly"
6. node db/migrate.mjs --docker --url "postgres://club_migrator:ci-only-handoff@localhost:5433/club?sslmode=disable"
7. node db/migrate.mjs --docker --url "postgres://club_migrator:ci-only-handoff@localhost:5433/club?sslmode=disable"
8. docker exec -i kesher-pg psql -U postgres -d club -c "select n.nspname || '.' || p.proname as fn, p.proowner::regrole as owner, has_function_privilege('public', p.oid, 'EXECUTE') as public_exec from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast') and n.nspname not like 'pg_temp%' and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e') order by 1"
9. docker exec -i kesher-pg psql -U postgres -d club -c "select d.defaclrole::regrole as role, d.defaclobjtype as type, d.defaclnamespace as nsp, d.defaclacl as acl from pg_default_acl d where d.defaclobjtype = 'f' order by 1"
10. docker exec -i kesher-pg psql -U club_migrator -d club -c "create function ops.t1205_probe() returns integer language sql immutable as 'select 1'; select has_function_privilege('public', 'ops.t1205_probe()', 'EXECUTE') as public_exec; drop function ops.t1205_probe()"
11. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; select org.balance_band(42000) as band"
12. docker exec -i kesher-pg psql -U postgres -d club -c "select has_function_privilege('club_jit', 'org.balance_band(bigint)', 'EXECUTE') as jit_exec"
13. docker exec -i kesher-pg psql -U postgres -d club -c "create role t1205_probe nologin; grant usage on schema org to t1205_probe; set role t1205_probe; select org.balance_band(42000)"
14. docker exec -i kesher-pg psql -U postgres -d club -tc "select count(*) from pg_roles where rolname = 't1205_probe'"
15. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into ledger.account (id, owner_party_id, type, currency, normal_side) values ('01938a00-0000-7000-8000-000000001205', '01938a00-0000-7000-8000-000000001206', 'wallet', 'USD', 'C'); insert into ledger.journal (id, idempotency_key, kind, effective_at) values ('01938a00-0000-7000-8000-000000001207', 't1205-unbalanced', 'load', now()); insert into ledger.posting (journal_id, account_id, currency, amount_minor) values ('01938a00-0000-7000-8000-000000001207', '01938a00-0000-7000-8000-000000001205', 'USD', 100)"
16. docker exec -i kesher-pg psql -U postgres -d club -tc "select count(*) from ledger.journal where idempotency_key = 't1205-unbalanced'"
17. docker rm -f kesher-pg
Expected:
- Step 3 ends without an error (the new line is `ALTER DEFAULT PRIVILEGES`). Steps 4 and 5 print `ALTER ROLE` and `GRANT`.
- Step 6 prints `ok` for all nine schemas (ledger migrates to version 0043, org to 0015) and Atlas accepts both `atlas.sum` files; step 7 has nothing to apply for every schema.
- Step 8: exactly five rows, `ledger.assert_balanced`, `ops.request_link_guard`, `ops.workflow_marker_delete_guard`, `org.balance_band`, `org.staff_idp_link_unlink_once`, each with owner `club_migrator` and `public_exec` = `f`.
- Step 9: one row, `club_migrator | f | 0 | {club_migrator=X/club_migrator}` (no `=X/` entry, which would be PUBLIC). The migrating role is `club_migrator` here, so ledger/0043's two statements wrote the same entry.
- Step 10: `CREATE FUNCTION`, then `public_exec` = `f`, then `DROP FUNCTION`.
- Step 11: `SET`, then `band` = `ok`.
- Step 12: `jit_exec` = `f`.
- Step 13: `CREATE ROLE`, `GRANT`, `SET`, then `ERROR:  permission denied for function balance_band` (the function's denial; a message naming schema `org` is a FAIL). The error rolls the whole -c back, so step 14 prints `0`.
- Step 15: `SET`, `INSERT 0 1`, `INSERT 0 1` (two lines, not three: the posting insert succeeds, but the deferred balance trigger fires at the implicit commit of the -c and psql prints its error in place of the third statement's result; verified on a local Postgres 16 with psql 16), then `ERROR:  UNBALANCED journal 01938a00-0000-7000-8000-000000001207` with context `PL/pgSQL function ledger.assert_balanced()` (the trigger fired with PUBLIC EXECUTE revoked; a 42501 permission error is a FAIL). Step 16 prints `0`.
Report back: the output of steps 3 to 16 (trimmed), the date, and any difference from the expected. Then step 17.

## Result
PASS, 2026-12-07 (Asia/Jerusalem 23:08), runner worktree at 04505df0, throwaway postgres:16 (docker 29.10.1). Step 3 piped through docker cp + psql -f (PowerShell pipe did not apply roles.sql here); same file.
- Step 6: ok for all nine schemas (ledger 43 / org 15, Atlas accepted both atlas.sum); step 7: nothing to apply.
- Step 8: 5 rows (ledger.assert_balanced, ops.request_link_guard, ops.workflow_marker_delete_guard, org.balance_band, org.staff_idp_link_unlink_once), owner club_migrator, public_exec f.
- Step 9: club_migrator | f | 0 | {club_migrator=X/club_migrator}. Step 10: public_exec f. Step 11: band ok. Step 12: jit_exec f.
- Step 13: ERROR: permission denied for function balance_band; step 14: 0.
- Step 15: SET, INSERT 0 1, INSERT 0 1, ERROR: UNBALANCED journal 01938a00-0000-7000-8000-000000001207 (assert_balanced trigger fired); step 16: 0.
- Container removed. No differences from expected.

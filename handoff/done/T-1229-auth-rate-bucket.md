Task: T-1229 · Branch: claude/t-1229-passkey-rate-limit · Needs: docker
Why: the cloud has no real Postgres; the new `identity.auth_rate_bucket` table (migration 0014) and its `club_app` grants must be applied and checked on the desktop Postgres.
Steps (from repo root, PowerShell on Windows unless stated; `$PG` is the desktop Postgres connection string of the migrator role, as in earlier handoffs):
1. psql $PG -v ON_ERROR_STOP=1 -f db/migrations/identity/0014_auth_rate_bucket.sql
2. psql $PG -c "select count(*) from identity.auth_rate_bucket"
3. psql $PG -c "set role club_app; insert into identity.auth_rate_bucket (address_index, window_start, hits) values (decode(repeat('ab', 32), 'hex'), '2026-12-07T10:00:00Z', 1)"
4. psql $PG -c "set role club_app; insert into identity.auth_rate_bucket (address_index, window_start, hits) values (decode(repeat('ab', 32), 'hex'), '2026-12-07T10:00:00Z', 1) on conflict (address_index, window_start) do update set hits = identity.auth_rate_bucket.hits + 1 returning hits"
5. psql $PG -c "set role club_app; update identity.auth_rate_bucket set hits = hits + 1 where window_start = '2026-12-07T10:00:00Z'"
6. psql $PG -c "set role club_app; insert into identity.auth_rate_bucket (address_index, window_start, hits) values (decode('abcd', 'hex'), '2026-12-07T10:00:00Z', 1)"
7. psql $PG -c "set role club_app; insert into identity.auth_rate_bucket (address_index, window_start, hits) values (decode(repeat('cd', 32), 'hex'), '2026-12-07T10:00:00Z', 0)"
8. psql $PG -c "set role club_app; delete from identity.auth_rate_bucket where window_start = '2026-12-07T10:00:00Z'"
9. psql $PG -c "select grantee, privilege_type from information_schema.role_table_grants where table_schema = 'identity' and table_name = 'auth_rate_bucket' and grantee = 'club_app' order by 2"
10. psql $PG -c "set role club_app; create table identity.t1229_probe (x int)"
Expected: step 1 applies cleanly. Step 3 inserts one row. Step 4 returns hits = 2. Step 5 updates 1 row. Step 6 fails (check constraint: address_index must be 32 bytes) and step 7 fails (check constraint: hits must be positive). Step 8 deletes 1 row. Step 9 lists exactly DELETE, INSERT, SELECT, UPDATE (and nothing else). Step 10 fails with permission denied, so club_app has no more than row access. Each step is its own `psql -c` so a deliberately failing statement does not roll back another.
Report back: the psql output of steps 1 to 10, trimmed.

## Result

Outcome: PASSED (run by the desktop checker on postgres:16 in Docker, runner worktree; the request was already merged to main, so this result is recorded afterwards, from the checker log).

- Run adapted to docker exec ($PG was undefined in the original steps), identity 0014 via migrate.
- Count 0; insert ok; upsert hits=2; update 1; bad 2-byte key and hits=0 inserts produced no success; delete 1.
- Grants DELETE/INSERT/SELECT/UPDATE; create table by club_app refused. All matched.

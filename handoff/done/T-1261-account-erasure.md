Task: T-1261 · Branch: claude/t-1261-account-erasure · Needs: docker
Why: the cloud has no real Postgres; migration identity/0016 (the `erased_at` column and the `security definer` function identity.erase_closed_party, EXECUTE for club_app only) must be applied and checked on the desktop Postgres 16, and apps/api/src/identity/erasure.pg.test.ts (skipped without a database) must run against it as club_app.
Steps (from repo root, PowerShell on Windows unless stated; `$PG` is the desktop Postgres connection string of the migrator role, `$PG_APP` that of club_app, as in earlier handoffs; both point at a throwaway database, never a real one):
1. psql $PG -v ON_ERROR_STOP=1 -f db/migrations/identity/0016_account_erasure.sql
2. psql $PG -c "select column_name, data_type, is_nullable from information_schema.columns where table_schema = 'identity' and table_name = 'user_account' and column_name = 'erased_at'"
3. psql $PG -c "select p.prosecdef, pg_get_userbyid(p.proowner) as owner, p.proconfig, has_function_privilege('public', p.oid, 'EXECUTE') as public_exec, has_function_privilege('club_app', p.oid, 'EXECUTE') as app_exec from pg_proc p where p.oid = 'identity.erase_closed_party(uuid, bytea, bytea)'::regprocedure"
4. psql $PG -c "insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ('00000000-0000-7000-8000-000000001261', decode(repeat('aa', 32), 'hex'), decode('00', 'hex'), 'active', now())"
5. psql $PG -c "insert into identity.member_display_name (party_id, first_name, updated_at) values ('00000000-0000-7000-8000-000000001261', decode('01', 'hex'), now())"
6. psql $PG_APP -c "select identity.erase_closed_party('00000000-0000-7000-8000-000000001261', decode(repeat('bb', 32), 'hex'), decode('02', 'hex'))"
7. psql $PG -c "update identity.user_account set status = 'closed' where party_id = '00000000-0000-7000-8000-000000001261'"
8. psql $PG_APP -c "delete from identity.member_display_name where party_id = '00000000-0000-7000-8000-000000001261'"
9. psql $PG_APP -c "select identity.erase_closed_party('00000000-0000-7000-8000-000000001261', decode(repeat('bb', 32), 'hex'), decode('02', 'hex'))"
10. psql $PG -c "select (select count(*) from identity.member_display_name where party_id = '00000000-0000-7000-8000-000000001261') as names, encode(phone_index, 'hex') as phone_index, erased_at is not null as erased from identity.user_account where party_id = '00000000-0000-7000-8000-000000001261'"
11. psql $PG_APP -c "select identity.erase_closed_party('00000000-0000-7000-8000-000000001261', decode(repeat('cc', 32), 'hex'), decode('03', 'hex'))"
12. psql $PG_APP -c "delete from ledger.journal where false"
13. psql $PG -c "select grantee, privilege_type from information_schema.role_table_grants where table_schema = 'identity' and table_name in ('member_display_name', 'member_funding_details', 'recipient_profile', 'recipient_profile_history', 'device', 'user_account') and grantee = 'club_app' and privilege_type = 'DELETE'"
14. psql $PG -c "delete from identity.user_account where party_id = '00000000-0000-7000-8000-000000001261'"
15. (from repo root, with `$env:TEST_PG_URL = $PG` and `$env:TEST_PG_URL_APP = $PG_APP`) pnpm --filter @zuz/api exec vitest run src/identity/erasure.pg.test.ts
Expected: step 1 applies cleanly. Step 2 lists `erased_at`, `timestamp with time zone`, YES. Step 3: prosecdef t, owner club_migrator, proconfig `{"search_path=pg_catalog, identity"}`, public_exec f, app_exec t. Steps 4 and 5 insert one row each. Step 6 fails (the account is not closed: `erase_closed_party: the account is not closed`, SQLSTATE P0001). Step 7 updates 1 row. Step 8 fails with permission denied for table member_display_name. Step 9 returns `t`. Step 10 returns names 0, the phone_index `bb` repeated 32 times, erased t. Step 11 returns `f`, and the index stays `bb...`. Step 12 fails with permission denied for table journal. Step 13 returns no rows. Step 14 deletes 1 row (the probe row of step 4, as the migrator). Step 15: every test passes and none is skipped (5 in the file: the erase and its second call, the refusals, the denied direct deletes, the ledger, the function's attributes). Each step is its own `psql -c`, so a deliberately failing statement (steps 6, 8, 12) does not roll back another.
Report back: the psql output of steps 1 to 14 and the vitest summary of step 15, trimmed.

## Result
PASS (desktop checker, 2026-12-08, runner @ b77de63e, throwaway Postgres 16 in Docker, trust auth, migrated as `postgres`).
- Step 1: `node db/migrate.mjs --docker` applied identity to 0016; rerun a no-op.
- Step 2: erased_at / timestamp with time zone / YES. Step 3: prosecdef t, proconfig `{"search_path=pg_catalog, identity"}`, public_exec f, app_exec t (owner shows `postgres` here because that role migrated; `club_migrator` in a real deploy).
- Steps 4-5 inserted 1 row each. Step 6 refused: `erase_closed_party: the account is not closed` (P0001). Step 7 UPDATE 1. Step 8 `permission denied for table member_display_name`. Step 9 `t`. Step 10 names 0, phone_index `bb`x32, erased t. Step 11 `f`, index stays `bb...`. Step 12 `permission denied for table journal`. Step 13 no rows. Step 14 DELETE 1.
- Step 15: `vitest run src/identity/erasure.pg.test.ts` 5 passed, 0 skipped (needed `grant connect on database club to club_app` in the throwaway DB; first run failed only with 42501 on connect).

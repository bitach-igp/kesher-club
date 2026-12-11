Task: T-1446 · Branch: feat/T-1446 · Needs: docker
Why: Migration ledger/0051_projection_authorization.sql creates ledger.projection_authorization (insert-only for club_app, select and insert only); the cloud has only PGlite, so the real Postgres 16 apply, the grants and the refusals need a real Postgres 16. No data is deleted outside the throwaway container (t1446-pg, port 5446). Each statement whose success another depends on is its own psql -c (one -c is one transaction, so a deliberately failing statement would roll back its predecessors).
Steps (from repo root, PowerShell on Windows unless stated):
1. docker run --name t1446-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5446:5432 -d postgres:16
2. Start-Sleep -Seconds 8
3. Get-Content -Raw db/roles.sql | docker exec -i t1446-pg psql -U postgres -d club -v ON_ERROR_STOP=1
4. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5446/club?sslmode=disable"
5. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5446/club?sslmode=disable"
6. docker exec -i t1446-pg psql -U postgres -d club -c "set role club_app; insert into ledger.projection_account (id, kind, subject_id, currency, market, opened_at) values ('00000000-0000-7000-8000-000000144601', 'per_diem', '00000000-0000-7000-8000-0000001446a1', 'USD', 'US', now())"
7. docker exec -i t1446-pg psql -U postgres -d club -c "set role club_app; insert into ledger.projection_authorization (id, account_id, status, amount_minor, currency, mcc, observed_at, bank_created_at) values ('00000000-0000-7000-8000-000000144601', '00000000-0000-7000-8000-000000144601', 'authorized', 100, 'USD', '5812', now(), now())"
8. docker exec -i t1446-pg psql -U postgres -d club -c "set role club_app; insert into ledger.projection_authorization (id, account_id, status, amount_minor, currency, mcc, observed_at, bank_created_at) values ('00000000-0000-7000-8000-000000144602', '00000000-0000-7000-8000-000000144601', 'authorized', 0, 'USD', null, now(), now())"
9. docker exec -i t1446-pg psql -U postgres -d club -c "set role club_app; insert into ledger.projection_authorization (id, account_id, status, amount_minor, currency, mcc, observed_at, bank_created_at) values ('00000000-0000-7000-8000-000000144603', '00000000-0000-7000-8000-000000144601', 'completed', 100, 'USD', null, now(), now())"
10. docker exec -i t1446-pg psql -U postgres -d club -c "set role club_app; update ledger.projection_authorization set amount_minor = 1 where id = '00000000-0000-7000-8000-000000144601'"
11. docker exec -i t1446-pg psql -U postgres -d club -c "set role club_app; delete from ledger.projection_authorization where id = '00000000-0000-7000-8000-000000144601'"
12. docker exec -i t1446-pg psql -U postgres -d club -c "set role club_app; insert into ledger.projection_authorization (id, account_id, status, amount_minor, currency, mcc, observed_at, bank_created_at) values ('00000000-0000-7000-8000-000000144604', '00000000-0000-7000-8000-000000144601', 'authorized', -1, 'USD', null, now(), now())"
13. docker exec -i t1446-pg psql -U postgres -d club -c "set role club_app; insert into ledger.projection_authorization (id, account_id, status, amount_minor, currency, mcc, observed_at, bank_created_at) values ('00000000-0000-7000-8000-000000144605', '00000000-0000-7000-8000-000000144601', 'authorized', 1, 'USD', '58a2', now(), now())"
14. docker exec -i t1446-pg psql -U postgres -d club -c "set role club_app; insert into ledger.projection_authorization (id, account_id, status, amount_minor, currency, mcc, observed_at, bank_created_at) values ('00000000-0000-7000-8000-000000144606', '00000000-0000-7000-8000-000000144601', 'pending', 1, 'USD', null, now(), now())"
15. docker exec -i t1446-pg psql -U postgres -d club -c "set role club_app; insert into ledger.projection_authorization (id, account_id, status, amount_minor, currency, mcc, observed_at, bank_created_at) values ('00000000-0000-7000-8000-000000144607', '00000000-0000-7000-8000-000000144601', 'authorized', 1, 'ILS', null, now(), now())"
16. docker exec -i t1446-pg psql -U postgres -d club -c "insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('projection_authorization', '00000000-0000-7000-8000-000000144601', 'crowded', 'k:handoff:1|a:1|authorized|100')"
17. docker exec -i t1446-pg psql -U postgres -d club -c "insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('projection_authorization', '00000000-0000-7000-8000-000000144608', 'crowded', 'k:handoff:1|a:1|authorized|100')"
18. docker exec -i t1446-pg psql -U postgres -d club -c "select grantee, table_schema, table_name, privilege_type from information_schema.role_table_grants where grantee = 'club_app' and table_name = 'projection_authorization' order by 4"
19. docker rm -f t1446-pg
Expected: step 4 applies ledger 0051 with `ok` (0050 and earlier already in place on a fresh database, applied in the same run) and Atlas accepts `atlas.sum`; step 5 applies nothing; steps 6 to 9 succeed (INSERT 0 1), including the $0 authorization of step 8; step 10 (update) and step 11 (delete) fail with `permission denied for table projection_authorization`; step 12 (amount -1) fails on the check `projection_authorization_amount_minor_check`; step 13 (mcc `58a2`) fails on the check `projection_authorization_mcc_check`; step 14 (status `pending`) fails on the check `projection_authorization_status_check`; step 15 (an ILS row on a USD account) fails on the composite foreign key `projection_authorization_account_id_currency_fkey`; step 16 succeeds (INSERT 0 1); step 17 fails on the primary key `external_ref_pkey` (provider, external_id), so the same observation twice is one key; step 18 lists exactly INSERT and SELECT for club_app on ledger.projection_authorization.
Report back: the output of steps 4 to 18 (trimmed), the date, and any difference from the expected. Then step 19.

## Result
PASS, 2026-12-11 (runner worktree at eb42dc3a, Docker 29.10.1, postgres:16, container t1446-pg removed). Matches Expected on every step.
- Step 4: migrations applied, `ok` for ledger, identity, org, billing, legal, addons, notify, audit, agent (ledger 0051 applied, atlas.sum accepted). Step 5: "No migration files to execute".
- Steps 6, 7, 8, 9: INSERT 0 1 each (including the $0 authorization of step 8).
- Step 10 (update) and 11 (delete): `ERROR: permission denied for table projection_authorization`.
- Step 12: violates check `projection_authorization_amount_minor_check`. Step 13: `projection_authorization_mcc_check`. Step 14: `projection_authorization_status_check`.
- Step 15: foreign key `projection_authorization_account_id_currency_fkey` (key (account_id, ILS) not present in projection_account).
- Step 16: INSERT 0 1. Step 17: duplicate key violates unique constraint `external_ref_pkey`.
- Step 18: club_app has exactly INSERT and SELECT on ledger.projection_authorization.
- Step 19: container removed.

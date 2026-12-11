Task: T-1436 · Branch: feat/T-1436 · Needs: docker
Why: Migration ledger/0050_projection.sql creates ledger.projection_account, _entry, _balance, _link (insert-only for club_app) and ops.projection_cursor; the cloud has only PGlite, so the real Postgres 16 apply, the grants and the refusals need a real Postgres 16. No data is deleted outside the throwaway container. Each statement whose success another depends on is its own psql -c (one -c is one transaction, so a deliberately failing statement would roll back its predecessors).
Steps (from repo root, PowerShell on Windows unless stated):
1. docker run --name t1436-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5433:5432 -d postgres:16
2. Start-Sleep -Seconds 8
3. Get-Content -Raw db/roles.sql | docker exec -i t1436-pg psql -U postgres -d club -v ON_ERROR_STOP=1
4. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
5. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
6. docker exec -i t1436-pg psql -U postgres -d club -c "set role club_app; insert into ledger.projection_account (id, kind, subject_id, currency, market, opened_at) values ('00000000-0000-7000-8000-000000143601', 'per_diem', '00000000-0000-7000-8000-0000001436a1', 'ILS', 'IL', now())"
7. docker exec -i t1436-pg psql -U postgres -d club -c "set role club_app; insert into ledger.projection_entry (id, account_id, direction, amount_minor, currency, posted_at, recorded_at) values ('00000000-0000-7000-8000-000000143602', '00000000-0000-7000-8000-000000143601', 'credit', 100, 'ILS', now(), now())"
8. docker exec -i t1436-pg psql -U postgres -d club -c "set role club_app; insert into ledger.projection_balance (id, account_id, balance_minor, available_minor, currency, read_at) values ('00000000-0000-7000-8000-000000143604', '00000000-0000-7000-8000-000000143601', 100, null, 'ILS', now())"
9. docker exec -i t1436-pg psql -U postgres -d club -c "insert into ops.transfer (id, idempotency_key, kind, amount_minor, currency, state, market) values ('00000000-0000-7000-8000-000000143603', 'handoff-t1436-transfer', 'p2p', 100, 'ILS', 'created', 'IL')"
10. docker exec -i t1436-pg psql -U postgres -d club -c "set role club_app; insert into ledger.projection_link (entry_id, transfer_id, linked_at) values ('00000000-0000-7000-8000-000000143602', '00000000-0000-7000-8000-000000143603', now())"
11. docker exec -i t1436-pg psql -U postgres -d club -c "set role club_app; insert into ops.projection_cursor (account_id, listed_through, updated_at) values ('00000000-0000-7000-8000-000000143601', now(), now())"
12. docker exec -i t1436-pg psql -U postgres -d club -c "set role club_app; update ops.projection_cursor set listed_through = now(), updated_at = now() where account_id = '00000000-0000-7000-8000-000000143601'"
13. docker exec -i t1436-pg psql -U postgres -d club -c "set role club_app; update ledger.projection_entry set amount_minor = 1 where id = '00000000-0000-7000-8000-000000143602'"
14. docker exec -i t1436-pg psql -U postgres -d club -c "set role club_app; delete from ledger.projection_entry where id = '00000000-0000-7000-8000-000000143602'"
15. docker exec -i t1436-pg psql -U postgres -d club -c "set role club_app; insert into ledger.projection_entry (id, account_id, direction, amount_minor, currency, posted_at, recorded_at) values ('00000000-0000-7000-8000-000000143605', '00000000-0000-7000-8000-000000143601', 'credit', 0, 'ILS', now(), now())"
16. docker exec -i t1436-pg psql -U postgres -d club -c "set role club_app; insert into ledger.projection_entry (id, account_id, direction, amount_minor, currency, posted_at, recorded_at) values ('00000000-0000-7000-8000-000000143607', '00000000-0000-7000-8000-000000143601', 'credit', 5, 'USD', now(), now())"
17. docker exec -i t1436-pg psql -U postgres -d club -c "set role club_app; delete from ops.projection_cursor where account_id = '00000000-0000-7000-8000-000000143601'"
18. docker exec -i t1436-pg psql -U postgres -d club -c "insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('projection_entry', '00000000-0000-7000-8000-000000143602', 'crowded', 'handoff-acct-a|t:c:1')"
19. docker exec -i t1436-pg psql -U postgres -d club -c "insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('projection_entry', '00000000-0000-7000-8000-000000143606', 'crowded', 'handoff-acct-a|t:c:1')"
20. docker exec -i t1436-pg psql -U postgres -d club -c "select grantee, table_schema, table_name, privilege_type from information_schema.role_table_grants where grantee = 'club_app' and table_name like 'projection\_%' order by 2, 3, 4"
21. docker rm -f t1436-pg
Expected: step 4 applies ledger 0050 with `ok` and Atlas accepts `atlas.sum`; step 5 applies nothing; steps 6 to 12 succeed (INSERT 0 1, UPDATE 1); step 13 (update) and step 14 (delete) on ledger.projection_entry fail with `permission denied for table projection_entry`; step 15 fails on the check amount_minor > 0; step 16 (a USD entry on an ILS account) fails on the composite foreign key (account_id, currency); step 17 (delete on ops.projection_cursor) fails with `permission denied for table projection_cursor`; step 18 succeeds (INSERT 0 1); step 19 fails on the primary key (provider, external_id); step 20 lists select and insert for club_app on the four ledger.projection_* tables, and select, insert and update on ops.projection_cursor, with no delete and no update on any ledger table.
Report back: the output of steps 4 to 20 (trimmed), the date, and any difference from the expected. Then step 21.

## Result
PASS, 2026-12-11 (Asia/Jerusalem ~10:10), runner at e80e40a6, Docker 29.10.1, postgres:16 (container t1436-pg removed).
- Step 4: `ok` on all 9 schemas (ledger 0050 applied, atlas.sum accepted). Step 5: "No migration files to execute".
- Steps 6-12: INSERT 0 1 (x6 incl. transfer in step 9), step 12 UPDATE 1.
- Step 13/14: `permission denied for table projection_entry`.
- Step 15: violates check constraint `projection_entry_amount_minor_check`.
- Step 16: violates foreign key `projection_entry_account_id_currency_fkey`.
- Step 17: `permission denied for table projection_cursor`.
- Step 18: INSERT 0 1. Step 19: duplicate key `external_ref_pkey` (provider, external_id).
- Step 20: club_app has SELECT+INSERT on the four ledger.projection_* tables; SELECT+INSERT+UPDATE on ops.projection_cursor; no UPDATE/DELETE on any ledger table.
No difference from expected.

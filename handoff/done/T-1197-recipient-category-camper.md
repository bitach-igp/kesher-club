Task: T-1197 · Branch: claude/t-1197-camper-category-2 · Needs: docker
Why: Identity 0017 and ledger 0045 replace four category checks (identity.recipient_profile, identity.recipient_profile_history, ops.transfer_recipient_context, ops.recipient_invite) with the ten-value set, each added NOT VALID after dropping the old one by its generated name. PGlite passes the tests; the drop-by-name, the NOT VALID state and the refusals need a real postgres:16. Each statement whose success another depends on is its own `-c` (one `-c` is one transaction, so a deliberate failure would roll back its predecessors). Steps 14 to 17 are EXPECTED to be refused. This runs in a throwaway container.
Steps (from repo root, PowerShell on Windows unless stated):
1. docker run --name kesher-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5433:5432 -d postgres:16
2. Start-Sleep -Seconds 8
3. do { docker exec kesher-pg pg_isready -h 127.0.0.1 -U postgres -d club; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep -Seconds 2 } while ($true)
4. Get-Content -Raw db/roles.sql | docker exec -i kesher-pg psql -U postgres -d club -v ON_ERROR_STOP=1
5. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
6. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
7. docker exec -i kesher-pg psql -U postgres -d club -c "select 'identity' as schema, count(*) as migrations, max(version) as latest from atlas_identity.atlas_schema_revisions union all select 'ledger', count(*), max(version) from atlas_ledger.atlas_schema_revisions"
8. docker exec -i kesher-pg psql -U postgres -d club -c "select conrelid::regclass as tbl, conname, convalidated from pg_constraint where contype = 'c' and conrelid in ('identity.recipient_profile'::regclass, 'identity.recipient_profile_history'::regclass, 'ops.transfer_recipient_context'::regclass, 'ops.recipient_invite'::regclass) and pg_get_constraintdef(oid) like '%category%' order by 1"
9. docker exec -i kesher-pg psql -U postgres -d club -c "insert into ops.transfer (id, idempotency_key, kind, from_party_id, to_party_id, amount_minor, currency, state, market) values ('00000000-0000-7000-8000-000001197001', 'h1197-a', 'p2p', '00000000-0000-7000-8000-0000011970a1', '00000000-0000-7000-8000-0000011970b1', 100, 'ILS', 'created', 'IL'), ('00000000-0000-7000-8000-000001197002', 'h1197-b', 'p2p', '00000000-0000-7000-8000-0000011970a1', '00000000-0000-7000-8000-0000011970b1', 100, 'ILS', 'created', 'IL')"
10. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.recipient_profile (party_id, category, updated_at) values ('00000000-0000-7000-8000-0000011970c1', 'camper', now())"
11. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.recipient_profile_history (id, party_id, revision, category, recorded_at) values ('00000000-0000-7000-8000-000001197101', '00000000-0000-7000-8000-0000011970c1', 1, 'camper', now())"
12. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into ops.transfer_recipient_context (transfer_id, category, created_at) values ('00000000-0000-7000-8000-000001197001', 'camper', now())"
13. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into ops.recipient_invite (id, sender_party_id, phone_index, phone_sealed, category, status, created_at, expires_at, updated_at) values ('00000000-0000-7000-8000-000001197201', '00000000-0000-7000-8000-0000011970a1', decode(repeat('c1', 32), 'hex'), decode('01', 'hex'), 'camper', 'open', now(), now() + interval '14 days', now())"
14. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.recipient_profile (party_id, category, updated_at) values ('00000000-0000-7000-8000-0000011970c2', 'astronaut', now())"
15. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.recipient_profile_history (id, party_id, revision, category, recorded_at) values ('00000000-0000-7000-8000-000001197102', '00000000-0000-7000-8000-0000011970c2', 1, 'astronaut', now())"
16. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into ops.transfer_recipient_context (transfer_id, category, created_at) values ('00000000-0000-7000-8000-000001197002', 'astronaut', now())"
17. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into ops.recipient_invite (id, sender_party_id, phone_index, phone_sealed, category, status, created_at, expires_at, updated_at) values ('00000000-0000-7000-8000-000001197202', '00000000-0000-7000-8000-0000011970a1', decode(repeat('c2', 32), 'hex'), decode('01', 'hex'), 'astronaut', 'open', now(), now() + interval '14 days', now())"
18. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.recipient_profile (party_id, category, updated_at) values ('00000000-0000-7000-8000-0000011970c3', 'rabbi', now())"
19. docker exec -i kesher-pg psql -U postgres -d club -c "select (select count(*) from identity.recipient_profile where category = 'camper') as profile, (select count(*) from identity.recipient_profile_history where category = 'camper') as history, (select count(*) from ops.transfer_recipient_context where category = 'camper') as context, (select count(*) from ops.recipient_invite where category = 'camper') as invite"
Expected:
- **Step 3:** ends with `accepting connections`. **Steps 5 and 6:** 5 prints `ok` for every schema (identity at 0017, ledger at 0045); 6 reports none pending. If step 5 fails with a checksum error, the atlas.sum of identity or ledger is stale: report it and stop.
- **Step 7:** identity latest `0017`, ledger latest `0045`.
- **Step 8:** exactly four rows, one per table, named `<table>_category_check`, each with `convalidated = f` (added NOT VALID); a fifth row would be an old check left under another name.
- **Step 9:** `INSERT 0 2`. **Steps 10 to 13:** each `INSERT 0 1` (a camper row in each of the four tables).
- **Steps 14 to 17:** each fails with a check violation, named `recipient_profile_category_check`, `recipient_profile_history_category_check`, `transfer_recipient_context_category_check` and `recipient_invite_category_check` in that order (a bogus category is still refused, and the NOT VALID check is enforced on new rows).
- **Step 18:** `INSERT 0 1` (an old value still passes).
- **Step 19:** `1 | 1 | 1 | 1`.
Report back: the output of steps 5 to 19 (trimmed), the date, and whether any refusal differed from the expected one. Then docker rm -f kesher-pg.

## Result
2026-12-08 04:12 (Asia/Jerusalem), desktop checker, runner worktree on 40fc5363, postgres:16 throwaway container (removed). All steps matched.
- Steps 5/6: ok for every schema; second run: "No migration files to execute".
- Step 7: identity 17 migrations, latest 0017; ledger 45, latest 0045.
- Step 8: four rows, each <table>_category_check (recipient_invite, transfer_recipient_context, recipient_profile, recipient_profile_history), convalidated = f.
- Step 9: INSERT 0 2. Steps 10-13: INSERT 0 1 each (camper accepted in all four tables).
- Steps 14-17: refused as expected, with recipient_profile_category_check, recipient_profile_history_category_check, transfer_recipient_context_category_check, recipient_invite_category_check, in that order.
- Step 18: INSERT 0 1 (old value rabbi still passes). Step 19: 1 | 1 | 1 | 1.

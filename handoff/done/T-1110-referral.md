Task: T-1110 · Branch: card/T-1110 · Needs: docker
Why: Migration identity/0010 adds identity.referral_code (one code per member: primary key on party_id, a unique index on code, a check that a code is 8 characters from the 32-symbol alphabet) and identity.referral_attribution (insert-only for club_app; a unique index on referred_party_id so the first attribution stands, and a check that nobody is credited to themselves). The service takes `pg_advisory_xact_lock(hashtextextended('referral-code:' || party_id, 0))` before it reads or makes a member's code, and credits a new member with one `insert ... select ... on conflict do nothing`; PGlite has one connection, so two simultaneous first calls for one member and two simultaneous attributions for one new member can only be shown on real Postgres 16 under READ COMMITTED. Each statement whose success another depends on is in its own `-c`; a `-c` holding several statements is one transaction, so every deliberately failing statement is alone in its `-c` (steps 10 to 13b, 15 to 22 and the backstop in 26). The concurrency steps run two psql sessions from PowerShell jobs. Nothing here is a real person: the ids and codes are made up, no text is sent and no vendor is called.
Steps (from repo root, PowerShell on Windows unless stated):
1. docker run --name kesher-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5433:5432 -d postgres:16
2. Start-Sleep -Seconds 8
3. Get-Content -Raw db/roles.sql | docker exec -i kesher-pg psql -U postgres -d club -v ON_ERROR_STOP=1
4. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
5. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
6. docker exec -i kesher-pg psql -U postgres -d club -c "select count(*) as migrations, max(version) as latest from atlas_identity.atlas_schema_revisions"
7. docker exec -i kesher-pg psql -U postgres -d club -c "show default_transaction_isolation"
8. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.referral_code (party_id, code, created_at) values ('00000000-0000-7000-8000-000000111001', 'KM7Q2XDA', now())"
9. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.referral_code (party_id, code, created_at) values ('00000000-0000-7000-8000-000000111002', 'T4HNW9RB', now())"
10. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.referral_code (party_id, code, created_at) values ('00000000-0000-7000-8000-000000111003', 'KM7Q2XDA', now())"
11. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.referral_code (party_id, code, created_at) values ('00000000-0000-7000-8000-000000111001', 'ZZZZZZZZ', now())"
12. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.referral_code (party_id, code, created_at) values ('00000000-0000-7000-8000-000000111003', 'km7q2xda', now())"
13. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.referral_code (party_id, code, created_at) values ('00000000-0000-7000-8000-000000111003', 'KM7Q2XD0', now())"
13a. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.referral_code (party_id, code, created_at) values ('00000000-0000-7000-8000-000000111003', 'KM7Q2XDO', now())"
13b. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.referral_code (party_id, code, created_at) values ('00000000-0000-7000-8000-000000111003', 'KM7Q2XD', now())"
14. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.referral_attribution (id, referred_party_id, ambassador_party_id, recorded_at) values ('00000000-0000-7000-8000-000000111201', '00000000-0000-7000-8000-000000111101', '00000000-0000-7000-8000-000000111001', now())"
15. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.referral_attribution (id, referred_party_id, ambassador_party_id, recorded_at) values ('00000000-0000-7000-8000-000000111202', '00000000-0000-7000-8000-000000111101', '00000000-0000-7000-8000-000000111002', now())"
16. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.referral_attribution (id, referred_party_id, ambassador_party_id, recorded_at) values ('00000000-0000-7000-8000-000000111203', '00000000-0000-7000-8000-000000111001', '00000000-0000-7000-8000-000000111001', now())"
17. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; update identity.referral_attribution set ambassador_party_id = '00000000-0000-7000-8000-000000111002' where referred_party_id = '00000000-0000-7000-8000-000000111101'"
18. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; delete from identity.referral_attribution where referred_party_id = '00000000-0000-7000-8000-000000111101'"
19. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; truncate identity.referral_attribution"
20. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; update identity.referral_code set code = 'QQQQQQQQ' where party_id = '00000000-0000-7000-8000-000000111001'"
21. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; delete from identity.referral_code where party_id = '00000000-0000-7000-8000-000000111001'"
22. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; truncate identity.referral_code"
23. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; begin; select current_setting('transaction_isolation') as isolation; commit;"
24. Two first calls for one member, with the lock the service takes. Job A holds the lock and its open transaction four seconds after inserting; job B starts a second later, waits on the lock, and under READ COMMITTED its existence check takes a new snapshot after the lock, sees A's row, and inserts nothing. Step 24, one block:
    $mk = { param($code) docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; begin; select current_setting('transaction_isolation') as isolation; select pg_advisory_xact_lock(hashtextextended('referral-code:' || '00000000-0000-7000-8000-000000111004', 0)); insert into identity.referral_code (party_id, code, created_at) select '00000000-0000-7000-8000-000000111004', '$code', now() where not exists (select 1 from identity.referral_code where party_id = '00000000-0000-7000-8000-000000111004'); select pg_sleep(4); commit;" }
    $a = Start-Job -ScriptBlock $mk -ArgumentList 'RACEAAAA'
    Start-Sleep -Seconds 1
    $b = Start-Job -ScriptBlock $mk -ArgumentList 'RACEBBBB'
    Wait-Job $a, $b | Out-Null
    Receive-Job $a, $b
25. docker exec -i kesher-pg psql -U postgres -d club -c "select code, (select count(*) from identity.referral_code where party_id = '00000000-0000-7000-8000-000000111004') as codes from identity.referral_code where party_id = '00000000-0000-7000-8000-000000111004'"
26. The same race with no lock and no existence check, to show the primary key is the backstop: the second session waits on the first one's uncommitted row, and when it commits fails on the duplicate member. Step 26, one block:
    $nolock = { param($code) docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; begin; insert into identity.referral_code (party_id, code, created_at) values ('00000000-0000-7000-8000-000000111005', '$code', now()); select pg_sleep(4); commit;" }
    $a = Start-Job -ScriptBlock $nolock -ArgumentList 'RACEAAA2'
    Start-Sleep -Seconds 1
    $b = Start-Job -ScriptBlock $nolock -ArgumentList 'RACEBBB2'
    Wait-Job $a, $b | Out-Null
    Receive-Job $a, $b
27. docker exec -i kesher-pg psql -U postgres -d club -c "select code from identity.referral_code where party_id = '00000000-0000-7000-8000-000000111005'"
28. Two simultaneous attributions for one new member, the one statement the service runs. Job A inserts and holds its transaction four seconds; job B starts a second later, waits on the unique index, and when A commits does nothing. Step 28, one block:
    $att = { param($id, $code) docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; begin; insert into identity.referral_attribution (id, referred_party_id, ambassador_party_id, recorded_at) select '$id', '00000000-0000-7000-8000-000000111102', c.party_id, now() from identity.referral_code c where c.code = '$code' and c.party_id <> '00000000-0000-7000-8000-000000111102' on conflict do nothing; select pg_sleep(4); commit;" }
    $a = Start-Job -ScriptBlock $att -ArgumentList '00000000-0000-7000-8000-000000111301', 'KM7Q2XDA'
    Start-Sleep -Seconds 1
    $b = Start-Job -ScriptBlock $att -ArgumentList '00000000-0000-7000-8000-000000111302', 'T4HNW9RB'
    Wait-Job $a, $b | Out-Null
    Receive-Job $a, $b
29. docker exec -i kesher-pg psql -U postgres -d club -c "select ambassador_party_id, (select count(*) from identity.referral_attribution where referred_party_id = '00000000-0000-7000-8000-000000111102') as rows from identity.referral_attribution where referred_party_id = '00000000-0000-7000-8000-000000111102'"
30. Counts read across schemas as the app role, for the first ambassador (R1 is one of two members credited to them): approved T1 and a settled P2P send of their own. Step 30a:
    docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at, updated_at) values ('kyc-t1110', '00000000-0000-7000-8000-000000111101', 'T1', 'IL', 'sim', 'approved', now(), now() + interval '1 day', now())"
    Step 30b:
    docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into ops.transfer (id, idempotency_key, kind, from_party_id, to_party_id, amount_minor, currency, state, market, created_at, updated_at) values ('00000000-0000-7000-8000-000000111401', 'k-t1110', 'p2p', '00000000-0000-7000-8000-000000111101', '00000000-0000-7000-8000-000000111999', 100, 'ILS', 'settled', 'IL', now(), now())"
    Step 30c:
    docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into ops.transfer_event (transfer_id, to_state, at) values ('00000000-0000-7000-8000-000000111401', 'settled', now())"
    Step 30d:
    docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; select count(x.referred_party_id)::int as sign_ups, count(x.referred_party_id) filter (where exists (select 1 from identity.kyc_session k where k.party_id = x.referred_party_id and k.status = 'approved'))::int as verified, count(x.referred_party_id) filter (where exists (select 1 from ops.transfer t join ops.transfer_event e on e.transfer_id = t.id where t.kind = 'p2p' and t.from_party_id = x.referred_party_id and e.to_state = 'settled'))::int as first_transfer from identity.referral_attribution x where x.ambassador_party_id = '00000000-0000-7000-8000-000000111001'"
31. docker rm -f kesher-pg
Expected: step 4 prints `ok` for every schema, identity at 10 migrations; step 5 reports no pending migrations. Step 6 prints 10 and 0010. Step 7 prints `read committed`. Steps 8 and 9 print `INSERT 0 1`. Step 10 fails with `duplicate key value violates unique constraint "referral_code_code_idx"` (a code belongs to one member). Step 11 fails on `referral_code_pkey` (a member has one code). Steps 12, 13, 13a and 13b fail on `referral_code_code_check` (upper case only, no 0, O, 1 or I, exactly 8). Step 14 prints `INSERT 0 1`. Step 15 fails on `referral_attribution_referred_idx` (the first attribution stands). Step 16 fails on `referral_attribution_check` (no self-credit). Steps 17 to 22 fail with `permission denied for table referral_attribution` or `referral_code` (update, delete and truncate are never granted). Step 23 prints `read committed`. In step 24 both sessions print `read committed`; the job that took the lock first prints `INSERT 0 1`, the other waits about three seconds and prints `INSERT 0 0`; step 25 prints `RACEAAAA | 1`. In step 26 the first job prints `INSERT 0 1`; the second waits about three seconds and fails with `duplicate key value violates unique constraint "referral_code_pkey"`; step 27 prints `RACEAAA2`. In step 28 the first job prints `INSERT 0 1`, the second waits about three seconds and prints `INSERT 0 0`; step 29 prints the first ambassador's id (`...111001`) and 1. Steps 30a to 30c print `INSERT 0 1`; step 30d prints `2 | 1 | 1` (the first ambassador has two sign-ups, R1 from step 14 and the one that won the race in step 28; only R1 passed T1 and sent).
Report back: the console output of steps 4, 6, 7, 10 to 13b, 15 to 29 and 30d.

## Result
Outcome: PASS, every expected outcome. Run 2026-11-29 21:06 (Asia/Jerusalem) by the Kesher desktop checker on Zvi's PC (Docker 29.9.3, postgres:16) from the runner worktree at 9d36c66. Script and full log: `06-ops\runs\T-1110.ps1` / `T-1110.log` on the PC.
- Step 4: `Migrating to version 0010 (10 migrations in total)` for identity; `ok` for ledger, identity, org, billing, legal, addons, notify, audit, agent. Step 5: `No migration files to execute` for every schema.
- Step 6: `10 | 0010`. Step 7: `read committed`.
- Steps 8, 9: `INSERT 0 1`.
- Step 10: `duplicate key value violates unique constraint "referral_code_code_idx"` (Key (code)=(KM7Q2XDA)).
- Step 11: `duplicate key value violates unique constraint "referral_code_pkey"`.
- Steps 12, 13, 13a, 13b: `violates check constraint "referral_code_code_check"` (km7q2xda, KM7Q2XD0, KM7Q2XDO, KM7Q2XD).
- Step 14: `INSERT 0 1`. Step 15: `duplicate key value violates unique constraint "referral_attribution_referred_idx"`. Step 16: `violates check constraint "referral_attribution_check"`.
- Steps 17 to 19: `permission denied for table referral_attribution`. Steps 20 to 22: `permission denied for table referral_code`.
- Step 23: `read committed`.
- Step 24: both sessions `read committed`; first `INSERT 0 1`, second (after the lock) `INSERT 0 0`. Step 25: `RACEAAAA | 1`.
- Step 26: first `INSERT 0 1`; second `duplicate key value violates unique constraint "referral_code_pkey"`. Step 27: `RACEAAA2`.
- Step 28: first `INSERT 0 1`, second `INSERT 0 0`. Step 29: `00000000-0000-7000-8000-000000111001 | 1`.
- Steps 30a to 30c: `INSERT 0 1`. Step 30d: `2 | 1 | 1`.
- Step 31: container removed.

Task: T-1119 · Branch: claude/t-1119-drift-resume-index · Needs: docker
Why: Migration audit/0003 adds a partial index on audit.entry (seq) for the drift sweep's resume scan; the cloud session only has PGlite, so the real Postgres 16 apply, Atlas's acceptance of atlas.sum and the plan check go on the PC.
Steps (from repo root, PowerShell on Windows unless stated):
1. docker run --name kesher-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5433:5432 -d postgres:16
2. Start-Sleep -Seconds 8
3. docker cp db/roles.sql kesher-pg:/tmp/roles.sql
4. docker exec kesher-pg psql -U postgres -d club -v ON_ERROR_STOP=1 -f /tmp/roles.sql
5. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
6. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
7. docker exec -i kesher-pg psql -U postgres -d club -c "select indexname, indexdef from pg_indexes where schemaname = 'audit' and tablename = 'entry' and indexname = 'entry_drift_resume_idx'"
8. docker exec -i kesher-pg psql -U postgres -d club -c "insert into audit.entry (id, actor_id, actor_role, action, subject, reason, payload, at, prev_hash, hash) select gen_random_uuid(), gen_random_uuid(), 'system', case when i <= 30000 then 'flag.flip' else 'institution.staff.deprovision' end, gen_random_uuid()::text, 'T-1119 probe', case when i <= 30000 then '{}'::jsonb else jsonb_build_object('source', case when i <= 33000 then 'scim' else 'drift' end, 'institutionId', gen_random_uuid(), 'eventId', 'e' || i) end, now(), case when i = 1 then 'genesis' else 'h' || (i - 1) end, 'h' || i from generate_series(1, 33050) as i"
9. docker exec -i kesher-pg psql -U postgres -d club -c "analyze audit.entry"
10. docker exec -i kesher-pg psql -U postgres -d club -c "explain select a.seq, a.subject, a.payload from audit.entry a where a.action = 'institution.staff.deprovision' and a.payload->>'source' = 'drift' and a.seq > 0 and (null::bigint is null or a.seq <= null::bigint) and not exists (select 1 from ops.workflow_marker m where m.subject_id = a.subject::uuid and m.kind in ('deprovision_finished:' || (a.payload->>'institutionId') || ':' || encode(sha256(convert_to(a.payload->>'eventId', 'UTF8')), 'hex'), 'deprovision_abandoned:' || (a.payload->>'institutionId') || ':' || encode(sha256(convert_to(a.payload->>'eventId', 'UTF8')), 'hex'))) order by a.seq limit 100"
11. docker exec -i kesher-pg psql -U postgres -d club -c "select grantee, privilege_type from information_schema.role_table_grants where grantee = 'club_app' and table_schema = 'audit' and table_name = 'entry' order by 2"
12. docker rm -f kesher-pg
Expected: step 4 runs roles.sql with no error (copied into the container, so no PowerShell pipe and no BOM, the T-0684 first-attempt failure). Step 5 prints `ok` for all nine schemas with audit migrating to version 0003 (Atlas accepts the atlas.sum written by `atlas migrate hash` in the cloud). Step 6 reports no migration files to execute for every schema. Step 7 returns one row: `CREATE INDEX entry_drift_resume_idx ON audit.entry USING btree (seq) WHERE ((action = 'institution.staff.deprovision'::text) AND ((payload ->> 'source'::text) = 'drift'::text))`. Step 8 prints `INSERT 0 33050`. Step 10's plan scans audit.entry through `entry_drift_resume_idx` (an Index Scan or a Bitmap Index Scan on it) and shows no `Seq Scan on entry`. Step 11 returns exactly `club_app | INSERT` and `club_app | SELECT`.
Report back: the console output of steps 5, 6, 7, 8, 10 and 11.

## Result
Passed on the PC (Docker 29.10.1, postgres:16), 2026-12-07, runner at c19c9f08.
- Step 4: roles.sql ran with no error.
- Step 5: ok for all nine schemas (ledger, identity, org, billing, legal, addons, notify, audit, agent); audit applied.
- Step 6: 'No migration files to execute' for every schema.
- Step 7: one row: CREATE INDEX entry_drift_resume_idx ON audit.entry USING btree (seq) WHERE ((action = 'institution.staff.deprovision'::text) AND ((payload ->> 'source'::text) = 'drift'::text))
- Step 8: INSERT 0 33050.
- Step 10: plan uses 'Index Scan using entry_drift_resume_idx on entry a (cost=0.14..8.40 rows=15)'; no Seq Scan on entry (the Seq Scan is on workflow_marker only).
- Step 11: club_app | INSERT and club_app | SELECT.

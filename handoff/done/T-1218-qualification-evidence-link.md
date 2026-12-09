Task: T-1218 · Branch: claude/t-1218-decision-evidence-doc · Needs: docker
Why: Migration identity/0015 adds `evidence_document_id` to identity.qualification and identity.qualification_history. It brings NOT VALID checks and NOT VALID foreign keys to identity.qualification_evidence, and replaces T-1103's two auto-named status checks (`qualification_check1`, `qualification_history_check`) with named `_status_shape` checks. It also extends club_app's column-level update grant on the current row only; the history stays insert-only. The cloud has only PGlite, so the drop-by-generated-name, the checks, the foreign keys and the grants need a real Postgres 16. This runs in a throwaway container, so there is no cleanup. Each statement is its own psql -c (one -c is one transaction). Steps 12 to 16 are EXPECTED to be refused.
Steps (from repo root, PowerShell on Windows unless stated):
1. docker run --name kesher-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=club -p 5433:5432 -d postgres:16
2. Start-Sleep -Seconds 8
3. Get-Content -Raw db/roles.sql | docker exec -i kesher-pg psql -U postgres -d club -v ON_ERROR_STOP=1
4. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
5. node db/migrate.mjs --docker --url "postgres://postgres:postgres@localhost:5433/club?sslmode=disable"
6. docker exec -i kesher-pg psql -U postgres -d club -c "select count(*) as migrations, max(version) as latest from atlas_identity.atlas_schema_revisions"
7. docker exec -i kesher-pg psql -U postgres -d club -c "select conrelid::regclass as tbl, conname from pg_constraint where conrelid in ('identity.qualification'::regclass, 'identity.qualification_history'::regclass) and contype in ('c', 'f') order by 1, 2"
8. docker exec -i kesher-pg psql -U postgres -d club -c "insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ('00000000-0000-7000-8000-000001218001', decode(repeat('a1', 32), 'hex'), decode('a1a1', 'hex'), 'active', now())"
9. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.qualification_evidence (id, document_id, party_id, revision, content_type, size_bytes, cipher_sha256, wrapped_key, key_id, uploaded_at, idempotency_key) values ('00000000-0000-7000-8000-000001218101', 'doc_abcdefghijklmnopqrstuvwxyz', '00000000-0000-7000-8000-000001218001', 1, 'image/png', 10, decode(repeat('b1', 32), 'hex'), decode('b1b1', 'hex'), 'document-kek-1', now(), 'ik-1218-0001')"
10. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.qualification (party_id, status, basis, evidence_document_id, reviewer_party_id, requested_at, decided_at, updated_at) values ('00000000-0000-7000-8000-000001218001', 'verified', 'probe_basis', 'doc_abcdefghijklmnopqrstuvwxyz', '00000000-0000-7000-8000-000001218901', now(), now(), now())"
11. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.qualification_history (id, party_id, revision, status, basis, evidence_document_id, reviewer_party_id, recorded_at) values ('00000000-0000-7000-8000-000001218201', '00000000-0000-7000-8000-000001218001', 1, 'verified', 'probe_basis', 'doc_abcdefghijklmnopqrstuvwxyz', '00000000-0000-7000-8000-000001218901', now())"
12. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.qualification (party_id, status, basis, reviewer_party_id, requested_at, decided_at, updated_at) values ('00000000-0000-7000-8000-000001218002', 'verified', 'probe_basis', '00000000-0000-7000-8000-000001218901', now(), now(), now())"
13. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.qualification (party_id, status, reason_code, evidence_document_id, reviewer_party_id, requested_at, decided_at, updated_at) values ('00000000-0000-7000-8000-000001218003', 'rejected', 'other', 'doc_abcdefghijklmnopqrstuvwxyz', '00000000-0000-7000-8000-000001218901', now(), now(), now())"
14. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; insert into identity.qualification (party_id, status, basis, evidence_document_id, reviewer_party_id, requested_at, decided_at, updated_at) values ('00000000-0000-7000-8000-000001218004', 'verified', 'probe_basis', 'doc_zzzzzzzzzzzzzzzzzzzzzzzzzz', '00000000-0000-7000-8000-000001218901', now(), now(), now())"
15. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; update identity.qualification_history set evidence_document_id = null where party_id = '00000000-0000-7000-8000-000001218001'"
16. docker exec -i kesher-pg psql -U postgres -d club -c "set role club_app; update identity.qualification set evidence_document_id = null where party_id = '00000000-0000-7000-8000-000001218001'"
17. docker exec -i kesher-pg psql -U postgres -d club -c "select q.status, q.evidence_document_id, h.evidence_document_id as history_doc from identity.qualification q join identity.qualification_history h using (party_id)"
Expected:
- **Migrate:** step 4 applies every schema, and step 5 is a no-op. If step 4 fails with a checksum error, the identity atlas.sum is stale: report it and stop.
- **Step 6:** the identity revisions, latest 0015.
- **Step 7:** `qualification_check` (requested_at <= updated_at) is still there. `qualification_check1` and `qualification_history_check` are gone. Named constraints now exist: `qualification_status_shape`, `qualification_verified_has_evidence`, `qualification_document_only_verified`, `qualification_evidence_document_fk`, and the matching `qualification_history_*` four. The single-column checks from 0011 and 0015 are listed too.
- **Steps 8 to 11:** each inserts one row (`INSERT 0 1`). These are the probe member, their evidence copy, a verified current row naming only a document, and a verified history row naming only a document.
- **Step 12:** check violation `qualification_verified_has_evidence` (a verified row with neither pointer).
- **Step 13:** check violation `qualification_document_only_verified` (a rejected row carrying a document id).
- **Step 14:** foreign-key violation `qualification_evidence_document_fk` (an unknown document).
- **Step 15:** permission denied for table qualification_history (the history stays insert-only).
- **Step 16:** check violation `qualification_verified_has_evidence`, NOT permission denied. That proves club_app's new column grant is in place, while the checks still hold.
- **Step 17:** one row, `verified | doc_abcdefghijklmnopqrstuvwxyz | doc_abcdefghijklmnopqrstuvwxyz`.
Report back: the output of steps 4 to 17 (trimmed), the date, and whether any refusal differed from the expected one. Then docker rm -f kesher-pg.

## Result
PASS (desktop checker, before 2026-12-08 05:09, throwaway Postgres 16 in Docker; recorded 2026-12-09 from the checker state file `C:\dev\bitach\IGP\06-ops\desktop-checker.md`; the request was already on `main` when it ran, so the result could not be pushed to its branch).
- All expected outcomes matched.

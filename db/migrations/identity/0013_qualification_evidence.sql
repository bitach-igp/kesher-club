-- T-1216 sealed copies of qualification evidence (REQ-ADM-001)
-- Owner decision O5 (2026-12-07): keep copies of the evidence documents a member uploads, not references only. Behind phase1.qualificationEvidence.
-- One row per stored copy. The bytes are NOT here: the app seals them (AES-256-GCM, a fresh data key per document, the data key wrapped under
-- DOCUMENT_KEK) and puts the ciphertext through the DocumentStore port under `document_id`. This table holds the pointer and what is needed to open
-- the copy: `wrapped_key` (useless without the KEK) and `key_id` (which KEK wrapped it). `cipher_sha256` is the hash of the CIPHERTEXT only, never of
-- the plaintext, which would be a linkable fingerprint of an ID image. No original file name is stored (least data, constitution art. 9).
-- `party_id` references identity.user_account, the member (its primary key; identity.qualification has no foreign key either way).
-- `revision` is the member's qualification revision at upload. The table is insert-only: club_app gets select and insert, no update, delete or
-- truncate, until the retention policy says otherwise (T-1219 adds the deletion path with its own migration). A new table, so no NOT VALID.
create table identity.qualification_evidence (
  id               uuid primary key,
  document_id      text not null unique check (document_id ~ '^doc_[a-z]{26}$'),
  party_id         uuid not null references identity.user_account (party_id),
  revision         integer not null check (revision >= 1),
  content_type     text not null check (content_type in ('application/pdf', 'image/jpeg', 'image/png')),
  size_bytes       integer not null check (size_bytes > 0 and size_bytes <= 1048576),
  cipher_sha256    bytea not null check (length(cipher_sha256) = 32),
  wrapped_key      bytea not null,
  key_id           text not null,
  uploaded_at      timestamptz not null,
  idempotency_key  text not null unique
);

-- A member's copies, newest first (id breaks ties: uuidv7 ids minted in one millisecond tie on time).
create index qualification_evidence_party_idx on identity.qualification_evidence (party_id, uploaded_at desc, id desc);

grant select, insert on identity.qualification_evidence to club_app;

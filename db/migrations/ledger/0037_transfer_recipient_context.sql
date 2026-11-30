-- T-1105 send flow recipient context (REQ-PAY-001); enabling for phase 1 gap 4c
-- Who the sender says the recipient is: a category from a closed set and an optional statement of the recipient's tie to
-- Israel, kept beside the transfer and never on it. One row per transfer (transfer_id is the primary key, so it is unique):
-- a replay of the same send inserts nothing new. Insert-only: club_app gets select and insert, never update, delete or
-- truncate, so what the sender stated at send time is the record. The statement is the sender's own words, untrusted and
-- personal: bytea written by the app's PII cipher under this column's name, never plaintext, never indexed. No journal, no
-- ledger.* table and no ops.transfer column changes; nothing here reaches a vendor (the context never travels to Crowded).
-- The new table has no rows, so the check and the foreign key need no NOT VALID.
create table ops.transfer_recipient_context (
  transfer_id        uuid primary key references ops.transfer (id),
  category           text not null check (category in ('soldier', 'lone_soldier', 'yeshiva_student', 'seminary_student', 'university_student', 'rabbi', 'volunteer', 'program_participant', 'other')),
  israel_connection  bytea check (israel_connection is null or octet_length(israel_connection) > 0),
  created_at         timestamptz not null
);

grant select, insert on ops.transfer_recipient_context to club_app;

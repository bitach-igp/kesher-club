-- T-1183 send wizard context beside the transfer (REQ-PAY-010, REQ-PAY-005)
-- What the sender says about the recipient beyond T-1105's row (0037, unchanged): the recipient's name, the basis on which the recipient
-- qualifies and the organization the send goes through. One row per transfer (transfer_id is the primary key, so it is unique), written
-- by the app right after the transfer exists and before it is submitted, `on conflict do nothing`, so a replay keeps the FIRST row and a
-- transfer still `created` can gain the row a retry carries. Insert-only: club_app gets select and insert, never update, delete or
-- truncate, so what the sender stated at send time is the record. The name is a person's name typed by the sender: bytea written by the
-- app's PII cipher under this column's name, never plaintext, never indexed. The basis and the organization are the sender's claims,
-- closed values and not PII; nothing that decides money reads them. No journal, no ledger.* table and no ops.transfer column changes;
-- nothing here reaches a vendor. The new table has no rows, so the checks and the foreign key need no NOT VALID.
create table ops.transfer_send_wizard (
  transfer_id          uuid primary key references ops.transfer (id),
  recipient_name       bytea not null check (octet_length(recipient_name) > 0),
  qualification_basis  text not null check (qualification_basis in ('military_service', 'yeshiva_or_seminary_study', 'university_study', 'religious_service', 'youth_program_or_camp', 'volunteering', 'other')),
  organization_id      text not null check (organization_id ~ '^[a-z0-9-]{3,40}$'),
  created_at           timestamptz not null
);

grant select, insert on ops.transfer_send_wizard to club_app;

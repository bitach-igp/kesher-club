-- T-1135 phone opt-out list and a per-phone invite cap (enabling)
-- Phase 1 decision register section C; T-1104 follow-ups 1 and 2.
-- A stranger's number can be invited by many senders (each limited to 10 a day) and has no way to say stop. Two additions, both
-- on the invite path and neither moving money:
--  1. ops.phone_opt_out: numbers that must never be texted by an invite. Keyed by the phone's blind index (HMAC-SHA256, T-0024,
--     column context ops.phone_opt_out.phone, so it joins to no other table); there is no plain or sealed copy, so the table cannot
--     give a number back. Insert-only: club_app gets select and insert, never update, delete or truncate, so an opt-out can
--     never be quietly undone by the service role (a future opt-in is a new, reviewed change). One row per number (unique), so
--     a repeat is a no-op rather than a second row.
--  2. ops.recipient_invite.text_withheld: why an invite was recorded but no text was sent for it ('phone_cap': the number had
--     already been invited by the allowed number of other senders in the last 7 days; 'opted_out': the number is on the list above).
--     The sender sees an ordinary open invite in both cases (no oracle on either); only this column, never returned by the API,
--     tells the two apart. Set once at insert, so no update grant is added. Invites that withheld their text do not count
--     towards the cap (they texted nobody).
create table ops.phone_opt_out (
  id                    uuid primary key,
  phone_index           bytea not null unique check (octet_length(phone_index) = 32),
  recorded_by_party_id  uuid not null,     -- the staff member's derived id, or the system actor for an internal caller
  recorded_at           timestamptz not null
);
grant select, insert on ops.phone_opt_out to club_app;

alter table ops.recipient_invite add column text_withheld text;
-- Every existing row has the column null, so the check holds for them already: NOT VALID skips the scan and still guards new rows.
alter table ops.recipient_invite add constraint recipient_invite_text_withheld_check check (text_withheld in ('phone_cap', 'opted_out')) not valid;

-- The cap counts distinct senders that texted one phone in the last 7 days. A plain CREATE INDEX takes a share lock on the table
-- while it builds; the invite table has no live rows (phase1.recipientInvite is off in production), so the lock is accepted and the
-- rule waived for this statement, as ledger/0030 did. On a table with live traffic this would go in with CONCURRENTLY.
-- squawk-ignore require-concurrent-index-creation
create index recipient_invite_phone_recent on ops.recipient_invite (phone_index, created_at) where text_withheld is null;

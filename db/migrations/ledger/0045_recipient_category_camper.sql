-- T-1197 camper joins the recipient categories (REQ-PAY-009), extends T-1101, T-1104 and T-1105
-- The same closed set as identity 0017, in the two ledger-side places that hold it: the sender's context beside a transfer (0037) and the
-- invite's category (0035). Each check is dropped and re-added under its own name with the wider list; the new check goes on NOT VALID
-- (every existing row satisfies the wider set, so there is nothing to scan; it is enforced for every new row). A later VALIDATE is a
-- separate migration (Squawk: not in the same transaction as the ADD) and is not needed for correctness. Forward-only: 0035 and 0037 are
-- not edited. No grant changes.
-- squawk-ignore ban-drop-constraint
alter table ops.transfer_recipient_context drop constraint transfer_recipient_context_category_check;
alter table ops.transfer_recipient_context add constraint transfer_recipient_context_category_check check (category in ('soldier', 'lone_soldier', 'yeshiva_student', 'seminary_student', 'university_student', 'rabbi', 'camper', 'volunteer', 'program_participant', 'other')) not valid;

-- squawk-ignore ban-drop-constraint
alter table ops.recipient_invite drop constraint recipient_invite_category_check;
alter table ops.recipient_invite add constraint recipient_invite_category_check check (category in ('soldier', 'lone_soldier', 'yeshiva_student', 'seminary_student', 'university_student', 'rabbi', 'camper', 'volunteer', 'program_participant', 'other')) not valid;

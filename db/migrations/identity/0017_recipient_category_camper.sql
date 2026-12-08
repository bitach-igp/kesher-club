-- T-1197 camper joins the recipient categories (REQ-PAY-009), extends T-1101
-- The closed category set gains 'camper' (after 'rabbi'); the nine values already stored are unchanged. Both tables keep one check
-- under the name Postgres gave the inline one in 0009; each is dropped and re-added with the wider list. The new check goes on NOT VALID
-- (every existing row already satisfies the wider set, so there is nothing to scan; it is enforced for every new row). Forward-only:
-- 0009 is not edited.
-- squawk-ignore ban-drop-constraint
alter table identity.recipient_profile drop constraint recipient_profile_category_check;
alter table identity.recipient_profile add constraint recipient_profile_category_check check (category in ('soldier', 'lone_soldier', 'yeshiva_student', 'seminary_student', 'university_student', 'rabbi', 'camper', 'volunteer', 'program_participant', 'other')) not valid;

-- squawk-ignore ban-drop-constraint
alter table identity.recipient_profile_history drop constraint recipient_profile_history_category_check;
alter table identity.recipient_profile_history add constraint recipient_profile_history_category_check check (category in ('soldier', 'lone_soldier', 'yeshiva_student', 'seminary_student', 'university_student', 'rabbi', 'camper', 'volunteer', 'program_participant', 'other')) not valid;

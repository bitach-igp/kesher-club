-- Source: handoff/done/T-0636-cohort.md (steps 6 to 10). Migration org/0009: org.cohort and its insert-only placements org.cohort_member.
-- case: club_app creates a cohort and places a member; a backwards cohort is refused; one placement key places a member once; a placement cannot be updated
-- role: superuser
-- expect: ok 1
insert into org.institution (id, name, market) values ('00000000-0000-7000-8000-000000063601', 'Handoff Yeshiva', 'IL');
-- expect: ok 1
insert into org.member (id, institution_id, member_name, status) values ('00000000-0000-7000-8000-000000063602', '00000000-0000-7000-8000-000000063601', 'Handoff Student', 'active');
-- role: club_app
-- expect: ok 1
insert into org.cohort (id, institution_id, idempotency_key, name, starts_on, ends_on, created_by, created_at) values ('00000000-0000-7000-8000-000000063603', '00000000-0000-7000-8000-000000063601', 't0636-cohort', 'Shiur Aleph', '2026-09-01', '2027-06-30', '00000000-0000-7000-8000-0000000636a0', now());
-- expect: ok 1
insert into org.cohort_member (id, cohort_id, member_id, idempotency_key, placed_by, placed_at) values ('00000000-0000-7000-8000-000000063604', '00000000-0000-7000-8000-000000063603', '00000000-0000-7000-8000-000000063602', 't0636-place', '00000000-0000-7000-8000-0000000636a0', now());
-- expect: error 23514 constraint=cohort_check
insert into org.cohort (id, institution_id, idempotency_key, name, starts_on, ends_on, created_by, created_at) values ('00000000-0000-7000-8000-000000063605', '00000000-0000-7000-8000-000000063601', 't0636-bad', 'Backwards', '2027-06-30', '2026-09-01', '00000000-0000-7000-8000-0000000636a0', now());
-- expect: ok 0
insert into org.cohort_member (id, cohort_id, member_id, idempotency_key, placed_by, placed_at) values ('00000000-0000-7000-8000-000000063606', '00000000-0000-7000-8000-000000063603', '00000000-0000-7000-8000-000000063602', 't0636-place', '00000000-0000-7000-8000-0000000636a0', now()) on conflict (idempotency_key, member_id) do nothing;
-- The handoff ran the update with no where clause; scoped to this case's cohort so the refusal is the privilege, not the row set.
-- expect: error 42501
update org.cohort_member set cohort_id = cohort_id where cohort_id = '00000000-0000-7000-8000-000000063603';
-- expect: rows [["Shiur Aleph","1"]]
select c.name::text, count(cm.id)::text from org.cohort c left join org.cohort_member cm on cm.cohort_id = c.id where c.id = '00000000-0000-7000-8000-000000063603' group by c.name;

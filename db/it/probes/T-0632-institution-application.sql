-- Source: handoff/done/T-0632-institution-application.md (steps 6 to 9). Migration org/0008: org.institution_application (one per applicant)
-- and its insert-only event log.
-- case: club_app files an application and its submitted event; a second application by the same person is refused; the application is insert-only
-- role: superuser
-- expect: ok 1
insert into org.institution (id, name, market) values ('00000000-0000-7000-8000-000000063201', 'Handoff Yeshiva', 'IL');
-- role: club_app
-- expect: ok 1
insert into org.institution_application (id, institution_id, applicant_party_id, idempotency_key, legal_name, registration_number, address, created_at) values ('00000000-0000-7000-8000-000000063202', '00000000-0000-7000-8000-000000063201', '00000000-0000-7000-8000-0000000632a0', 't0632-check', 'Handoff Yeshiva', '580000000', '{}', now());
-- expect: ok 1
insert into org.institution_application_event (id, application_id, kind, by_party, at) values ('00000000-0000-7000-8000-000000063203', '00000000-0000-7000-8000-000000063202', 'submitted', '00000000-0000-7000-8000-0000000632a0', now());
-- role: superuser
-- expect: ok 1
insert into org.institution (id, name, market) values ('00000000-0000-7000-8000-000000063204', 'Second Yeshiva', 'IL');
-- role: club_app
-- expect: error 23505 constraint=institution_application_applicant_party_id_key
insert into org.institution_application (id, institution_id, applicant_party_id, idempotency_key, legal_name, registration_number, address, created_at) values ('00000000-0000-7000-8000-000000063205', '00000000-0000-7000-8000-000000063204', '00000000-0000-7000-8000-0000000632a0', 't0632-check-2', 'Second Yeshiva', '580000001', '{}', now());
-- expect: error 42501
update org.institution_application set legal_name = 'Changed' where id = '00000000-0000-7000-8000-000000063202';
-- expect: rows [["Handoff Yeshiva","submitted"]]
select a.legal_name::text, e.kind::text from org.institution_application a join org.institution_application_event e on e.application_id = a.id where a.id = '00000000-0000-7000-8000-000000063202';

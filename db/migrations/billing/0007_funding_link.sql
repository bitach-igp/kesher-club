-- T-1367 free funding links (REQ-WAL-015, REQ-WAL-014, REQ-INS-030): a funder with no plan and no payment method is linked to a member
-- by an invite the funder sent, or by the institution's one sign-up link to the roster's parent email. A link only makes the funder
-- someone the member may confirm on a per-diem enrolment; it is its own relation, never a billing.membership row, so no membership
-- reader sees it and a later paid membership is not blocked. The invite's token is stored as its hash only; the roster address is
-- stored as a hash only. Keys are scoped to their sender (sent_by), so one sender's key never replays or blocks another's invite.
-- org_member_id carries no cross-schema foreign key.
create table billing.funding_link_invite (
  id               uuid primary key,
  idempotency_key  text not null,
  kind             text not null check (kind in ('from_funder', 'from_institution')),
  funder_party_id  uuid,
  member_party_id  uuid,
  org_member_id    uuid,
  institution_id   uuid,
  member_name      text check (char_length(member_name) between 1 and 80),
  contact_kind     text check (contact_kind in ('phone', 'email')),
  contact          text,
  recipient_hash   text,
  token_hash       text not null unique,
  status           text not null check (status in ('open', 'accepted', 'expired', 'cancelled')),
  expires_at       timestamptz not null,
  sent_count       int not null default 1,
  last_sent_at     timestamptz not null,
  sent_by          uuid not null,
  link_id          uuid,
  decided_at       timestamptz,
  created_at       timestamptz not null,
  constraint funding_link_invite_kind_fields check (
    (kind = 'from_funder'
      and funder_party_id is not null and member_name is not null and contact_kind is not null and contact is not null
      and org_member_id is null and institution_id is null and recipient_hash is null)
    or
    (kind = 'from_institution'
      and member_party_id is not null and org_member_id is not null and institution_id is not null and recipient_hash is not null
      and member_name is null and contact_kind is null and contact is null)
  ),
  constraint funding_link_invite_sender_key unique (sent_by, idempotency_key)
);
create unique index funding_link_invite_one_open_funder_contact on billing.funding_link_invite (funder_party_id, contact) where kind = 'from_funder' and status = 'open';
create unique index funding_link_invite_one_open_enrolment on billing.funding_link_invite (org_member_id) where kind = 'from_institution' and status = 'open';
create index on billing.funding_link_invite (sent_by, created_at);

create table billing.funding_link (
  id               uuid primary key,
  member_party_id  uuid not null,
  funder_party_id  uuid not null,
  source           text not null check (source in ('funder_invite', 'institution_link')),
  invite_id        uuid not null references billing.funding_link_invite(id),
  status           text not null check (status in ('active', 'ended')),
  created_at       timestamptz not null,
  ended_at         timestamptz,
  ended_by         text check (ended_by in ('member', 'funder')),
  check (member_party_id <> funder_party_id)
);
create unique index funding_link_one_active_pair on billing.funding_link (member_party_id, funder_party_id) where status = 'active';
create index funding_link_active_funder on billing.funding_link (funder_party_id) where status = 'active';
create index on billing.funding_link (invite_id);

grant select, insert, update on billing.funding_link_invite to club_app;
grant select, insert, update on billing.funding_link to club_app;

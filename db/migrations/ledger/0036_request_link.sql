-- T-1109 request link (REQ-PAY-004); enabling for phase 1 gap 7
-- A member asks for money before the payer has joined: a link whose token only the requester and whoever they send it to
-- hold. The token is 256 random bits and is stored only as its SHA-256 (token_hash): the database cannot give a link back,
-- and nothing about a link (the id, the amount, the requester) leads to its token. The link carries the amount, an optional
-- note (untrusted member text) and 14 days. No money moves for a link: when someone who has joined and passed T1 claims it,
-- an ordinary ops.payment_request (T-0507) is created for them in the same transaction and paying it is the ordinary send.
-- States: open -> claimed (once; payment_request_id and claimed_by_party_id set together), open -> cancelled (the requester),
-- open -> expired (14 days; a link past expires_at is dead whatever its status says). The app may change the status and the
-- claim columns only: who asked, the amount, the note and the token hash can never change, and there is no delete.
create table ops.request_link (
  id                  uuid primary key,
  requester_party_id  uuid not null,
  token_hash          bytea not null unique check (octet_length(token_hash) = 32),
  amount_minor        bigint not null check (amount_minor > 0),
  currency            ledger.currency not null,
  note                text check (char_length(note) <= 140),   -- untrusted member text
  status              text not null default 'open' check (status in ('open','claimed','cancelled','expired')),
  payment_request_id  uuid references ops.payment_request (id),
  claimed_by_party_id uuid,
  created_at          timestamptz not null,
  expires_at          timestamptz not null,
  updated_at          timestamptz not null,
  check (expires_at > created_at),
  check ((status = 'claimed') = (payment_request_id is not null and claimed_by_party_id is not null)),
  check (claimed_by_party_id is null or claimed_by_party_id <> requester_party_id)
);
-- The requester's list and the daily cap count.
create index on ops.request_link (requester_party_id, created_at desc);
create index on ops.request_link (payment_request_id) where payment_request_id is not null;
create index on ops.request_link (expires_at) where status = 'open';

-- The state machine is enforced here, not only in the service: a link may leave `open` once (to claimed, cancelled or expired) and
-- never changes again, so cancelled, expired and claimed can never return to open or move to another end. There is no history
-- table: the row's status and updated_at are the whole record (the claim also leaves its ordinary payment request).
create function ops.request_link_guard() returns trigger language plpgsql as $$
begin
  if old.status <> 'open' then
    raise exception 'request_link % is %, and a link that has left open never changes', old.id, old.status using errcode = '23514';
  end if;
  return new;
end;
$$;
create trigger request_link_guard before update on ops.request_link for each row execute function ops.request_link_guard();

grant select, insert on ops.request_link to club_app;
grant update (status, payment_request_id, claimed_by_party_id, updated_at) on ops.request_link to club_app;

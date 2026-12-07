-- T-1229 per-address rate limit on the passkey ceremony routes (REQ-AUTH-001, REQ-AUTH-002, REQ-AUTH-006)
-- One row per (source address, clock minute): `hits` counts the calls of that minute across registerPasskey,
-- authenticatePasskey and stepUp, bumped by one atomic upsert so the count holds across API instances. The
-- address is stored only as its 32-byte blind index (HMAC-SHA256 under the PII index key, T-0024), never raw.
-- Rows expire: the call that opens a minute deletes rows from before the two previous minutes. New table, so
-- every constraint is validated on an empty table and nothing needs NOT VALID.
create table identity.auth_rate_bucket (
  address_index bytea       not null check (octet_length(address_index) = 32),
  window_start  timestamptz not null,
  hits          integer     not null check (hits > 0),
  primary key (address_index, window_start)
);
create index on identity.auth_rate_bucket (window_start);

grant select, insert, update, delete on identity.auth_rate_bucket to club_app;

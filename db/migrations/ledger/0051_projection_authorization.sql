-- T-1446 projection card authorizations (REQ-CRD-005, REQ-LED-003)
-- One row per OBSERVATION of a card authorization (ADR-019 decision 2 part 2: the projection is posted from "card authorizations" among its sources). An authorization is never a
-- ledger.journal or ledger.posting row, never a projection_entry and never moves a projected balance: the bank's `available` already reflects holds, and the compare uses posted rows only.
-- The key is an ops.external_ref row, entity_type 'projection_authorization', external_id '<cardRef>|<authorizationId>|<status>|<amountMinor>': a new status or a changed amount is a new row,
-- the same observation twice is one row. Vendor ids live only there. No merchant name, location or decline reason is stored: the port does not return them.
-- amount_minor may be 0: a card-verification authorization of $0 exists. The composite foreign key (account_id, currency) keeps the currency equal to the account's (unique (id, currency) of 0050).
-- insert-only: club_app gets select and insert, never update, delete or truncate. A new table with no rows: the constraints are inline.
create table ledger.projection_authorization (
  id              uuid primary key,
  account_id      uuid not null,
  status          text not null check (status in ('authorized', 'completed', 'canceled', 'declined')),
  amount_minor    bigint not null check (amount_minor >= 0),
  currency        ledger.currency not null,
  mcc             text check (mcc ~ '^[0-9]{4}$'),
  observed_at     timestamptz not null,          -- when we read it
  bank_created_at timestamptz not null,          -- the bank's time of the authorization (it does not move when the amount changes)
  foreign key (account_id, currency) references ledger.projection_account (id, currency)
);
create index projection_authorization_account_created on ledger.projection_authorization (account_id, bank_created_at);

grant select, insert on ledger.projection_authorization to club_app;

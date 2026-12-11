-- T-1436 projection tables (REQ-LED-002, REQ-LED-003)
-- Read-only memo accounts of the bank's own figures per customer bank account (ADR-019 decision 2 part 2), posted only from Crowded's reports.
-- A projection row is one-sided (what the bank told us), so it is NOT a ledger.journal or ledger.posting row: it cannot sum to zero and never touches the balance trigger.
-- Vendor ids live only in ops.external_ref: the account ref is entity_type 'projection_account'; the bank key of an entry is entity_type 'projection_entry',
-- external_id '<accountRef>|<transactionRef>' (one book transfer is two rows with the same transactionId, so two keys). No memo, title, summary, counterparty or merchant text is stored.
-- market is kept on projection_account although 0016 keeps the ledger market-free: a projection account is a bank account in one market and is read by that market's service (T-1436 card shape), and it is memo data, not a journal.
-- An entry's and a balance row's currency must equal its account's: the composite foreign key (account_id, currency) over unique (id, currency) enforces it.
-- The four ledger.projection_* tables are insert-only: club_app gets select and insert, never update, delete or truncate. A new table with no rows: the constraints are inline.
create table ledger.projection_account (
  id         uuid primary key,
  kind       text not null check (kind in ('per_diem', 'home')),
  subject_id uuid not null,                      -- the enrolment id (org.member.id) for per_diem, the institution id for home
  currency   ledger.currency not null,
  market     text not null check (market in ('IL', 'US')),
  opened_at  timestamptz not null,
  unique (kind, subject_id, currency),
  unique (id, currency)
);

create table ledger.projection_entry (
  id          uuid primary key,
  account_id  uuid not null,
  direction   text not null check (direction in ('credit', 'debit')),
  amount_minor bigint not null check (amount_minor > 0),
  currency    ledger.currency not null,
  posted_at   timestamptz not null,              -- the bank's time
  recorded_at timestamptz not null,
  foreign key (account_id, currency) references ledger.projection_account (id, currency)
);
create index projection_entry_account_posted on ledger.projection_entry (account_id, posted_at);

create table ledger.projection_balance (
  id              uuid primary key,
  account_id      uuid not null,
  balance_minor   bigint not null,
  available_minor bigint,                        -- null where the port gives none
  currency        ledger.currency not null,
  read_at         timestamptz not null,          -- one row per read of the bank's figures
  foreign key (account_id, currency) references ledger.projection_account (id, currency)
);
create index projection_balance_account_read on ledger.projection_balance (account_id, read_at);

create table ledger.projection_link (
  entry_id  uuid primary key references ledger.projection_entry (id),
  transfer_id uuid not null references ops.transfer (id),
  linked_at timestamptz not null
);
create index projection_link_transfer on ledger.projection_link (transfer_id);

-- ops.* is not insert-only: the cursor is moved forward by each listing, never deleted.
create table ops.projection_cursor (
  account_id     uuid primary key references ledger.projection_account (id),
  listed_through timestamptz not null,
  updated_at     timestamptz not null
);

grant select, insert on ledger.projection_account, ledger.projection_entry, ledger.projection_balance, ledger.projection_link to club_app;
grant select, insert, update on ops.projection_cursor to club_app;

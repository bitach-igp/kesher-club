-- T-1196 FX hedge attempts (REQ-FX-006, REQ-FX-007)
-- A conversion's vendor leg is pinned to the provider of its first vendor quote: the attempt is recorded (and its vendor quote id
-- in ops.external_ref, entity_type 'fx_hedge_attempt', never a column here) in one transaction BEFORE the only vendor call that
-- can fill, so every retry, on any instance, converts that same quote on that same provider. At most two attempts per
-- conversion: 1 under the conversion's own key, 2 (one re-quote after a definite QUOTE_EXPIRED) under `{key}:hedge:2`.
-- Insert-only: club_app gets select and insert, never update, delete or truncate. `provider` is the config name
-- (crowded-ils, currencycloud, simulator), not a vendor id. The unique key also indexes the transfer foreign key.
create table ops.fx_hedge_attempt (
  id          uuid primary key,
  transfer_id uuid not null references ops.transfer (id),
  attempt     integer  not null check (attempt in (1, 2)),
  provider    text not null,
  created_at  timestamptz not null,
  unique (transfer_id, attempt)
);
grant select, insert on ops.fx_hedge_attempt to club_app;

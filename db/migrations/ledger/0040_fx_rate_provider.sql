-- T-1198 the club rate records the provider that fed it (REQ-FX-008)
-- A port-published rate names the provider that priced its mid ('crowded-ils', 'currencycloud', 'simulator': a name from config, not a vendor id,
-- so a plain column and not an ops.external_ref row). A manual rate records none. Nullable, no default, no backfill: a row written before this
-- migration was fed by the only provider of the time or set by hand, and is left null. No constraint is added, so nothing is scanned.
alter table ops.fx_rate add column provider text;

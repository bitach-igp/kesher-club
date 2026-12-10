-- T-1414 delivery status store (enabling): one row per sent message, keyed by our own id, so getDelivery can answer from what SES and End User Messaging report (T-1154 D1 to D3).
-- message_ref is the entity_id of the ops.external_ref row (entity_type 'notify_message', provider, external_id = the vendor's message id): the vendor id lives only there (constitution 9).
-- status is the port's queued | sent | failed; failure_code is the port's code and is set exactly when status is failed. No recipient, address, phone number or payload is stored.
-- ops.* is not insert-only: club_app gets select, insert and update (no delete). A new table with no rows: the constraints are inline.
create table ops.notify_delivery (
  message_ref uuid primary key,
  provider text not null,
  channel text not null check (channel in ('email', 'sms')),
  status text not null check (status in ('queued', 'sent', 'failed')),
  failure_code text check (failure_code in ('INVALID_RECIPIENT', 'UNSUBSCRIBED', 'RATE_LIMITED', 'PROVIDER_UNAVAILABLE')),
  occurred_at timestamptz not null,
  updated_at timestamptz not null,
  market text not null check (market in ('IL', 'US')),
  check ((status = 'failed') = (failure_code is not null))
);
grant select, insert, update on ops.notify_delivery to club_app;

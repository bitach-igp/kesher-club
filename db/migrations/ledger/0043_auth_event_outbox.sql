-- T-1127 durable auth-event outbox (REQ-AUTH-008)
-- Until now `new_device_sign_in` and `passkey_added` went to an in-memory array nobody drained: no member was alerted for a passkey, social
-- or SSO sign-in on a new device, and a restart lost the events. A sign-in now inserts one ops.auth_event row BEFORE it writes the device
-- row (so a session never exists without its event; a failure between the two leaves an event whose retry finds it again), and the
-- worker's `auth-event-deliver` sends it through the notify port and records one ops.auth_event_delivery row. A run that fails records one
-- ops.auth_event_attempt row with the next time it is due (exponential backoff); after the last try, or when an undelivered event leaves
-- the 7-day window, a terminal attempt row (next_at null) stops it for good and the worker emits `auth.alert_undelivered`.
-- key is the event's idempotency key (new_device_sign_in:{party}:{device}, passkey_added:{party}:{credential id}): a replayed or concurrent sign-in from the same new device
-- inserts nothing a second time. The body is the event type, the party, the device id the client sent and the time: no IdP claim, no
-- subject, no email, no token. All three tables are insert-only for club_app (select and insert; no update, no delete, no truncate): an
-- event is delivered by adding its delivery row, never by changing the event.
create table ops.auth_event (
  id          uuid primary key,
  key         text not null unique,
  type        text not null check (type in ('new_device_sign_in', 'passkey_added')),
  party_id    uuid not null,
  device_id   text not null check (char_length(device_id) >= 1),
  occurred_at timestamptz not null,
  created_at  timestamptz not null default now()
);
-- The consumer reads the recent undelivered events in time order.
create index on ops.auth_event (occurred_at);

-- One row per delivered event; recipients is how many of the member's other devices were sent the alert (0: none could be reached).
create table ops.auth_event_delivery (
  event_id     uuid primary key references ops.auth_event (id),
  recipients   integer not null check (recipients >= 0),
  delivered_at timestamptz not null
);

-- One row per failed run of an event. error_class is a class name, never a message. next_at is when the event is due again; null marks the
-- terminal row (error_class 'gave_up' after the last try, 'expired' when it left the window undelivered): the consumer never takes it again.
create table ops.auth_event_attempt (
  event_id    uuid not null references ops.auth_event (id),
  attempt     integer not null check (attempt >= 1),
  error_class text not null,
  next_at     timestamptz,
  at          timestamptz not null,
  primary key (event_id, attempt)
);

grant select, insert on ops.auth_event, ops.auth_event_delivery, ops.auth_event_attempt to club_app;

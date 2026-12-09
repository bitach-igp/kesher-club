-- atlas:txmode none

-- T-1344 per-diem move recipient index (REQ-WAL-011) (enabling)
-- The closure's money-in-flight check (T-1333) reads the first legs of per-diem moves whose note names one of the closing member's
-- enrolments as RECIPIENT (the third `:` field of the `pdm1:` note), in every state: the recipient has no leg of its own to bound by
-- until `in` exists, and the `out` leg names only the sender's party. 0047 is limited to submitted and settled legs, so nothing indexed
-- this and each Close press scanned ops.transfer, once of them under the member's user-row lock. Partial: only per-diem first legs,
-- which ledger sends (both parties) never are. Built CONCURRENTLY so inserts into ops.transfer are not blocked while it builds.
-- squawk-ignore ban-concurrent-index-creation-in-transaction
create index concurrently transfer_per_diem_recipient_idx on ops.transfer (split_part(note, ':', 3))
  where kind = 'p2p' and to_party_id is null and from_party_id is not null and note like 'pdm1:%';

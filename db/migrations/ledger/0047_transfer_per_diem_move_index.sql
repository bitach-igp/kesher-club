-- atlas:txmode none

-- T-1322 per-diem move resume index (REQ-PAY-012) (enabling)
-- The per-diem move resume (T-1321) reads the first legs of unfinished moves: kind p2p with only a sender (`to_party_id is null`),
-- the `pdm1:` note, state submitted or settled, ordered by created_at then id after a cursor. Nothing indexed that, so each
-- 5-minute pass scanned ops.transfer. Partial: only those legs, which ledger sends (both parties) never are.
-- Built CONCURRENTLY so inserts into ops.transfer are not blocked while it builds; one statement, outside Atlas's transaction.
-- squawk-ignore ban-concurrent-index-creation-in-transaction
create index concurrently transfer_per_diem_move_idx on ops.transfer (created_at, id)
  where kind = 'p2p' and to_party_id is null and from_party_id is not null and note like 'pdm1:%' and state in ('submitted', 'settled');

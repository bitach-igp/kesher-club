-- atlas:txmode none

-- T-1236 FX sweep and repair index (REQ-FX-001) (enabling)
-- The FX sweep (T-0520, T-1233) and its repair scan (T-1235) select fx transfers by state ('submitted' past a cutoff, 'failed'
-- inside 24 h) ordered by updated_at; nothing indexed that, so every one-minute run scanned ops.transfer. Partial: only fx rows
-- in the two states the scans read. (state, updated_at): equality on state, then the range and the order on updated_at.
-- Built CONCURRENTLY so inserts into ops.transfer (every money movement) are not blocked while it builds; CONCURRENTLY cannot
-- run in a transaction, so the file opts out of Atlas's per-file transaction with the txmode directive above (the route
-- 0030_journal_transfer_id_index.sql named for a table with live traffic). One statement only: nothing to roll back together.
-- squawk-ignore ban-concurrent-index-creation-in-transaction
create index concurrently transfer_fx_sweep_idx on ops.transfer (state, updated_at) where kind = 'fx' and state in ('submitted', 'failed');

-- T-1119 partial index for the drift sweep's resume scan (REQ-AUTH-008). DirectoryDrift.unfinished (apps/worker directory-drift.ts)
-- pages audit.entry by seq for drift removals with no finished or abandoned marker; with no index it read every audit row each
-- cycle, a cost that grows with all audit traffic. The predicate is the scan's own filter (action and payload source 'drift'),
-- so the index holds only drift removals and is inert for every other query. Insert-only table: no grant changes.
-- Plain CREATE INDEX, not CONCURRENTLY: Atlas runs each file in one transaction (db/lint.mjs lints with --assume-in-transaction, and
-- no migration here uses `atlas:txmode none`), where CONCURRENTLY is refused. The build takes a share lock that blocks audit inserts
-- only while it runs; audit.entry is small pre-launch and `auth.orgSso` is dark, so the lock is accepted, as in ledger/0030.
-- squawk-ignore require-concurrent-index-creation
create index entry_drift_resume_idx on audit.entry (seq)
  where action = 'institution.staff.deprovision' and payload->>'source' = 'drift';

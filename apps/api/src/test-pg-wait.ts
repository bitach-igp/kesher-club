// T-1433: the forced wait of the two-connection probes (`*.pg.test.ts`), shared. T-1432 found that a wait which counts any `club_app` backend blocked in a statement like
// the awaited one can be satisfied by a backend of ANOTHER test file: CI runs every `*.pg.test.ts` at once against one database as `club_app`. The wait here counts
// only the waiting side's own backend (it carries the side's per-round `application_name`), and only while a backend of the holding side is among the pids that
// block it (`pg_blocking_pids`). It is for `*.pg.test.ts` files only (it names `pg_stat_activity`); PGlite has one connection and no such view.
import { randomBytes } from 'node:crypto';
import type { SqlClient } from './db.ts';

/** How long a forced wait may take before the round fails (the lock waits themselves are bounded by each probe's own `lock_timeout`). */
export const PG_WAIT_MS = 5_000;

/**
 * Names for the sides of ONE round: `{prefix}-{8 random hex}-{role}` for each role, one tag for the round, so no backend of another round or file can carry them.
 * `roundNames('t1410', 'refund', 'return')` is `{ refund: 't1410-1a2b3c4d-refund', return: 't1410-1a2b3c4d-return' }`.
 */
export const roundNames = <K extends string>(prefix: string, ...roles: readonly K[]): Record<K, string> => {
  const tag = randomBytes(4).toString('hex');
  return Object.fromEntries(roles.map((r) => [r, `${prefix}-${tag}-${r}`])) as Record<K, string>;
};

/**
 * Tags the open transaction: `application_name` is set for this transaction only (`set_config(…, true)`), so the backend is seen under `name` in `pg_stat_activity`
 * for as long as the transaction holds or waits for a lock, and under its pool name again afterwards. Call it once per transaction, before the statements under test.
 */
export const tagTransaction = (tx: SqlClient, name: string): Promise<unknown> => tx.query(`select set_config('application_name', $1, true)`, [name]);

export interface LockWait {
  /** A `like` pattern for the waiter's current statement (`pg_stat_activity.query`). */
  like: string;
  /** The `application_name` of the side that must be waiting. */
  waiter: string;
  /** The `application_name` of the side that must hold what the waiter waits for. */
  holder: string;
  /** Also require this `wait_event` (`advisory`, `transactionid`, `tuple`, `relation`). Omit for any lock wait. */
  event?: string;
  /** Default `PG_WAIT_MS`. */
  waitMs?: number;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Waits (polling `pg_stat_activity` through `admin`, which must read all backends: the owner) until the `waiter` side's own `club_app` backend is blocked on a lock in
 * a statement matching `like`, AND a `club_app` backend carrying the `holder`'s name is among `pg_blocking_pids` of it. Another file's backend waiting in the same
 * statement does not count, and neither does the waiter waiting on somebody else. Rejects after `waitMs`, naming both sides and the pattern.
 */
export async function waitForLockWait(admin: SqlClient, w: LockWait): Promise<void> {
  const until = Date.now() + (w.waitMs ?? PG_WAIT_MS);
  while (Date.now() < until) {
    const r = await admin.query<{ n: number }>(
      `select count(*)::int as n from pg_stat_activity w
        where w.wait_event_type = 'Lock' and ($4::text is null or w.wait_event = $4) and w.usename = 'club_app' and w.application_name = $2 and w.query like $1
          and exists (select 1 from pg_stat_activity h where h.application_name = $3 and h.usename = 'club_app' and h.pid = any(pg_blocking_pids(w.pid)))`,
      [w.like, w.waiter, w.holder, w.event ?? null],
    );
    if ((r.rows[0]?.n ?? 0) >= 1) return;
    await sleep(25);
  }
  throw new Error(`${w.waiter} did not wait on ${w.holder} for a lock in ${w.like}${w.event ? ` (${w.event})` : ''}`);
}

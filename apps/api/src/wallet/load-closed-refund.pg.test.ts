// T-1395 (TST-WAL-005; REQ-WAL-005): the 24-hour `REFUND_UNCONFIRMED` case against the vendor's refusal of the same closed-load refund, on two real
// Postgres connections as `club_app`. PGlite runs one transaction at a time, so `load-closed-refund.test.ts` can only run the two sides one after the
// other. P1: the refusal's `fail` transition is held after `escalateOn`'s `update ops.case` (it holds the refund row's `for update`); the sweep's
// `openUnconfirmedRefundCase` must wait on that row, then see `failed` and open nothing. P2 (pin): the unconfirmed case is opened and held under the same
// lock; the refusal waits, then brings the case to the vendor's code and keeps the old one as `was`. P3: five rounds of each order, no deadlock and no
// lock timeout. Row locks only: no advisory lock is added (P8 in `identity/phase1-races.pg.test.ts` reads the sources).
// Runs only when TEST_PG_URL (owner: seeds, `pg_stat_activity`) and TEST_PG_URL_APP (`club_app`: the services under test) name a migrated Postgres 16.
// The side that is held runs on its OWN wrapped `Database` (same pool), so a barrier pauses only its transaction. "Waiting" is observed in
// `pg_stat_activity` (bounded 5 s), never slept for: the waiting side's own backend (its per-round `application_name`), blocked by the holding side's (T-1433, `test-pg-wait.ts`). Every transaction sets a 15 s `lock_timeout`. Every party and key is fresh per run.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import type { Refund } from '@zuz/ports';
import type { Database, SqlClient } from '../db.ts';
import { AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { PG_WAIT_MS, roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { TransferService } from '../transfers/service.ts';
import { applyClosedRefund, closedRefundKey, openUnconfirmedRefundCase, REFUND_UNCONFIRMED_AFTER_MS, type ClosedRefundDeps } from './load-closed.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;

const NOW = new Date('2026-12-10T09:00:00Z');
const LATE = new Date(NOW.getTime() + REFUND_UNCONFIRMED_AFTER_MS + 60_000);
const PROVIDER = 'sim-t1395';
const WAIT_MS = PG_WAIT_MS;
const ROUND_MS = 20_000;

const deferred = () => {
  let release!: () => void;
  const p = new Promise<void>((r) => (release = r));
  return { p, release };
};
/** A barrier: `hold()` signals `entered` and waits until `release()`. Every probe releases its barriers in a `finally`, so nothing stays blocked. */
const barrier = () => {
  const entered = deferred();
  const gate = deferred();
  const b = { held: false, entered: entered.p, release: gate.release, hold: async (): Promise<void> => ((b.held = true), entered.release(), gate.p) };
  return b;
};
/** A barrier held after the transaction statement whose text matches `marker`. */
const holdAfter = (marker: RegExp) => {
  const b = barrier();
  return { ...b, held: () => b.held, hook: async (text: string): Promise<void> => (marker.test(text) ? b.hold() : undefined) };
};
type Held = ReturnType<typeof holdAfter>;
const quiet = <T,>(p: Promise<T>): Promise<T> => (p.catch(() => undefined), p);
const within = async <T,>(p: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error(`${what}: no answer in ${ms} ms`)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * The pool with a 15 s `lock_timeout` on every transaction, tagged with the side's `application_name` (T-1433: so `waitForLockWait` counts this side's own backend and
 * no other file's), and, optionally, a hook run after each statement inside it (the barrier).
 */
const wrap = (base: Database, name: string, after?: (text: string) => Promise<void>): Database => ({
  query: (t, p) => base.query(t, p),
  transaction: <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
    base.transaction(async (raw) => {
      await raw.query(`set local lock_timeout = '15s'`);
      await tagTransaction(raw, name);
      return fn({
        query: async <R,>(t: string, p?: readonly unknown[]) => {
          const r = await raw.query<R>(t, p);
          if (after) await after(t);
          return r;
        },
      });
    }),
});

run('T-1395 the 24-hour unconfirmed case against a refusal on real Postgres (two connections as club_app)', () => {
  let app: PgDatabase;
  let admin: PgDatabase;

  /**
   * Starts `first` (the side named `holder`) and waits until it holds its barrier, then starts `second` (the side named `waiter`) and waits until that side's own
   * backend is blocked by the holder's on a lock in a statement matching `like` (T-1433: `waitForLockWait`); the barrier is opened in `finally` whatever happens, and both outcomes are returned settled.
   */
  const race = async <A, B>(h: Held, first: () => Promise<A>, second: () => Promise<B>, like: string, holder: string, waiter: string): Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]> => {
    const a = quiet(first());
    let s: Promise<B> | undefined;
    try {
      await within(Promise.race([h.entered, a]), WAIT_MS, 'the first call at its barrier');
      if (!h.held()) {
        await a;
        throw new Error('the first call settled without reaching its barrier');
      }
      s = quiet(second());
      await waitForLockWait(admin, { like, waiter, holder });
    } finally {
      h.release();
    }
    return within(Promise.allSettled([a, s!]), ROUND_MS, 'both calls') as Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]>;
  };

  const deps = (db: Database): ClosedRefundDeps => {
    const ledger = new PostgresLedger(db);
    return { db, ledger, accounts: new AccountService(db, ledger), transfers: new TransferService(db, 'US'), provider: PROVIDER };
  };
  /** A `submitted` closed-load refund transfer, created as `club_app`, for a fresh load id. */
  const submittedRefund = async () => {
    const t = new TransferService(app, 'US');
    const member = uuidv7(NOW);
    // The load the refund belongs to: refused (MEMBER_CLOSED) loads stay `submitted` until the refund is settled or failed.
    const load = await t.apply((await t.create({ idempotencyKey: `t1395-load-${uuidv7(NOW)}`, kind: 'load', toPartyId: member, amount: money(5_000n, 'USD') }, NOW)).id, 'submit', NOW);
    const loadId = load.id;
    const made = await t.create({ idempotencyKey: closedRefundKey(loadId), kind: 'refund', fromPartyId: member, amount: money(5_000n, 'USD') }, NOW);
    const rt = await t.apply(made.id, 'submit', NOW, { reason: 'closed member load refund' });
    expect(rt.state).toBe('submitted');
    return { loadId, rt };
  };
  const refused = (loadId: string): Refund => ({ refundId: `re_${loadId.slice(-12)}`, loadId: `ld_${loadId.slice(-12)}`, amount: money(5_000n, 'USD'), status: 'failed', failureCode: 'REFUND_REFUSED' });
  const casesOf = async (loadId: string) => (await admin.query<{ payload: Record<string, unknown> }>(`select payload from ops.case where dedupe_key = $1`, [`load-member-closed-refund:${loadId}`])).rows;
  const stateOf = async (id: string) => (await admin.query<{ state: string }>('select state from ops.transfer where id = $1', [id])).rows[0]!.state;

  const AFTER_ESCALATE_UPDATE = /update ops\.case set payload/;
  const AFTER_UNCONFIRMED_LOCK = /select state, created_at from ops\.transfer where id = \$1 for update/;
  const S_WAITS = '%select state, created_at from ops.transfer%for update%';
  const W_WAITS = '%from ops.transfer where id%for update%';

  /** P1: W (the refusal) is held after `escalateOn`'s update; S (the 24-hour case) must wait on the refund row. */
  const refusalFirst = async (): Promise<void> => {
    const { loadId, rt } = await submittedRefund();
    const h = holdAfter(AFTER_ESCALATE_UPDATE);
    const side = roundNames('t1395', 'refusal', 'sweep');
    const [w, s] = await race(h, () => applyClosedRefund(deps(wrap(app, side.refusal, h.hook)), rt, refused(loadId), LATE), () => openUnconfirmedRefundCase(deps(wrap(app, side.sweep)), rt, LATE), S_WAITS, side.refusal, side.sweep);
    expect(w.status).toBe('fulfilled');
    expect((w as PromiseFulfilledResult<{ state: string }>).value.state).toBe('failed');
    expect(s.status).toBe('fulfilled');
    expect((s as PromiseFulfilledResult<boolean>).value).toBe(false);
    expect(await stateOf(rt.id)).toBe('failed');
    const cs = await casesOf(loadId);
    expect(cs).toHaveLength(1);
    expect(cs[0]!.payload).toMatchObject({ loadTransferId: loadId, refundTransferId: rt.id, failureCode: 'REFUND_REFUSED' });
    expect(cs[0]!.payload).not.toHaveProperty('was');
  };
  /** P2 (pin): S (the 24-hour case) is held after its `for update`; W (the refusal) must wait on the refund row. */
  const unconfirmedFirst = async (): Promise<void> => {
    const { loadId, rt } = await submittedRefund();
    const h = holdAfter(AFTER_UNCONFIRMED_LOCK);
    const side = roundNames('t1395', 'refusal', 'sweep');
    const [s, w] = await race(h, () => openUnconfirmedRefundCase(deps(wrap(app, side.sweep, h.hook)), rt, LATE), () => applyClosedRefund(deps(wrap(app, side.refusal)), rt, refused(loadId), LATE), W_WAITS, side.sweep, side.refusal);
    expect(s.status).toBe('fulfilled');
    expect((s as PromiseFulfilledResult<boolean>).value).toBe(true);
    expect(w.status).toBe('fulfilled');
    expect((w as PromiseFulfilledResult<{ state: string }>).value.state).toBe('failed');
    expect(await stateOf(rt.id)).toBe('failed');
    const cs = await casesOf(loadId);
    expect(cs).toHaveLength(1);
    expect(cs[0]!.payload).toMatchObject({ loadTransferId: loadId, refundTransferId: rt.id, failureCode: 'REFUND_REFUSED', was: 'REFUND_UNCONFIRMED' });
  };

  beforeAll(async () => {
    app = createPgDatabase(appUrl!, { max: 8 });
    admin = createPgDatabase(url!, { max: 2 });
    expect((await app.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
  }, 60_000);
  afterAll(async () => {
    await app.close();
    await admin.close();
  });

  it('P1 refusal first: the refusal is held after its case update; the 24-hour call waits on the refund row, then answers false; one case, REFUND_REFUSED, the refund failed', refusalFirst, 60_000);
  it('P2 unconfirmed first (pin): the 24-hour call is held after its `for update`; the refusal waits; released: one case, REFUND_REFUSED with `was` REFUND_UNCONFIRMED', unconfirmedFirst, 60_000);
  it('P3 five rounds of each order: no deadlock (40P01) and no lock timeout', async () => {
    for (let i = 0; i < 5; i += 1) {
      await refusalFirst();
      await unconfirmedFirst();
    }
  }, 240_000);
});

// T-1414 P1: two writers racing to mint the message ref for one new vendor id, on two real Postgres connections as `club_app`. PGlite is one connection, so
// `delivery-status.test.ts` S4 only pins the second writer's re-read path; here writer A's `ops.external_ref` insert is held open by a barrier while writer B's insert of the
// same `(provider, external_id)` waits on it. A commits; both `record`s resolve the SAME `message_ref`, one `external_ref` row and one status row remain, and the status is the
// higher-ranked of the two. Both orders. Pattern: `billing/funding-link-races.pg.test.ts`, with T-1432's wait: each side's transactions carry a per-round `application_name`
// (`set_config(..., true)`), and a waiter counts only when it carries the waiter's name AND a backend with the holder's name is in `pg_blocking_pids` of it, so a `club_app`
// backend of another `*.pg.test.ts` waiting on its own lock cannot open the barrier early.
// Runs only when TEST_PG_URL (owner: seeds, `pg_stat_activity`, reads) and TEST_PG_URL_APP (`club_app`: the store under test) name a migrated Postgres 16; CI's `postgres` job runs
// it. The held side runs on its OWN wrapped `Database` (same pool). "Waiting" is observed in `pg_stat_activity` (bounded 5 s), never slept for; every transaction sets a 15 s
// `lock_timeout`. Provider and vendor ids are random per run.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database, SqlClient } from '../db.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { DeliveryStatusStore } from './delivery-status.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;

/** The barrier and the wait match the SQL of `delivery-status.ts` by text: an edit to it must fail here, in every run, not leave a barrier that never fires. */
const MARKER = /insert into ops\.external_ref/;
const WAIT_LIKE = '%insert into ops.external_ref%';
describe('T-1414 the P1 barrier matches the store source', () => {
  it('exactly one statement in delivery-status.ts matches the barrier, it is the ref insert with `on conflict (provider, external_id) do nothing`, and the wait pattern matches it', () => {
    const src = readFileSync(new URL('./delivery-status.ts', import.meta.url), 'utf8');
    const sql = [...src.matchAll(/`((?:select|insert|update)[^`]*)`/g)].map((m) => m[1]!.replace(/\s+/g, ' ').trim());
    const hits = sql.filter((t) => MARKER.test(t));
    expect(hits).toEqual(['insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ($1, $2, $3, $4) on conflict (provider, external_id) do nothing']);
    const asRegExp = new RegExp(`^${WAIT_LIKE.split('%').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    expect(asRegExp.test(hits[0]!)).toBe(true);
    // the ref is re-read in a statement of its own, and the upsert is one statement that re-checks the rank
    expect(sql.filter((t) => /^select entity_id from ops\.external_ref/.test(t))).toHaveLength(1);
    expect(sql.filter((t) => /^insert into ops\.notify_delivery .* on conflict \(message_ref\) do update .* where /.test(t))).toHaveLength(1);
  });
});

const NOW = new Date('2026-12-10T09:00:00Z');
const WAIT_MS = 5_000;
const ROUND_MS = 20_000;

const deferred = () => {
  let release!: () => void;
  const p = new Promise<void>((r) => (release = r));
  return { p, release };
};
const quiet = <T,>(p: Promise<T>): Promise<T> => (p.catch(() => undefined), p);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const within = async <T,>(p: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error(`${what}: no answer in ${ms} ms`)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
};

/** The pool with a 15 s `lock_timeout` and the side's `application_name` on every transaction, and, optionally, a hook run after each statement inside it (the barrier). */
const wrap = (base: Database, name: string, after?: (text: string) => Promise<void>): Database => ({
  query: (t, p) => base.query(t, p),
  transaction: <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
    base.transaction(async (raw) => {
      await raw.query(`set local lock_timeout = '15s'`);
      await raw.query(`select set_config('application_name', $1, true)`, [name]);
      return fn({
        query: async <R,>(t: string, p?: readonly unknown[]) => {
          const r = await raw.query<R>(t, p);
          if (after) await after(t);
          return r;
        },
      });
    }),
});

run('T-1414 P1 two writers minting one delivery ref on real Postgres (two connections as club_app)', () => {
  let app: PgDatabase;
  let admin: PgDatabase;

  /** Waits until a backend named `waiter` is blocked on a lock in a statement matching `like` AND a backend named `holder` is among its blockers. */
  const waiting = async (like: string, waiter: string, holder: string): Promise<void> => {
    const until = Date.now() + WAIT_MS;
    while (Date.now() < until) {
      const r = await admin.query<{ n: number }>(
        `select count(*)::int as n from pg_stat_activity w
          where w.wait_event_type = 'Lock' and w.usename = 'club_app' and w.pid <> pg_backend_pid() and w.application_name = $2 and w.query like $1
            and exists (select 1 from pg_stat_activity h where h.application_name = $3 and h.pid = any (pg_blocking_pids(w.pid)))`,
        [like, waiter, holder],
      );
      if (r.rows[0]!.n >= 1) return;
      await sleep(25);
    }
    throw new Error(`no backend named ${waiter} waited on a lock held by ${holder} for ${like}`);
  };

  beforeAll(async () => {
    app = createPgDatabase(appUrl!, { max: 4 });
    admin = createPgDatabase(url!, { max: 2 });
    expect((await app.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
  }, 60_000);
  afterAll(async () => {
    await app.close();
    await admin.close();
  });

  const round = async (first: 'sent' | 'failed', second: 'sent' | 'failed'): Promise<void> => {
    const tag = randomBytes(4).toString('hex');
    const nameA = `t1414-${tag}-a`;
    const nameB = `t1414-${tag}-b`;
    const provider = `sim-t1414-${tag}`;
    const vendorId = `msg-${randomBytes(8).toString('hex')}`;
    const rec = (store: DeliveryStatusStore, status: 'sent' | 'failed') =>
      store.record({ provider, vendorMessageId: vendorId, channel: 'email', status, ...(status === 'failed' ? { failureCode: 'INVALID_RECIPIENT' as const } : {}), occurredAt: NOW, now: NOW });

    const entered = deferred();
    const gate = deferred();
    let held = false;
    const hook = async (text: string): Promise<void> => {
      if (MARKER.test(text) && !held) {
        held = true;
        entered.release();
        await gate.p;
      }
    };
    const a = quiet(rec(new DeliveryStatusStore(wrap(app, nameA, hook), 'IL'), first));
    let b: Promise<{ messageRef: string }> | undefined;
    try {
      await within(Promise.race([entered.p, a]), WAIT_MS, 'writer A at its barrier');
      if (!held) {
        await a;
        throw new Error('writer A settled without reaching its barrier');
      }
      b = quiet(rec(new DeliveryStatusStore(wrap(app, nameB), 'IL'), second));
      await waiting(WAIT_LIKE, nameB, nameA);
    } finally {
      gate.release();
    }
    const [ra, rb] = await within(Promise.all([a, b!]), ROUND_MS, 'both writers');
    expect(ra).toBeDefined();
    expect(rb).toBeDefined();
    expect(rb!.messageRef).toBe(ra!.messageRef);
    const refs = await admin.query<{ entity_id: string }>(`select entity_id from ops.external_ref where entity_type = 'notify_message' and provider = $1 and external_id = $2`, [provider, vendorId]);
    expect(refs.rows).toEqual([{ entity_id: ra!.messageRef }]);
    const rows = await admin.query<{ message_ref: string; status: string; failure_code: string | null }>(`select message_ref, status, failure_code from ops.notify_delivery where provider = $1`, [provider]);
    const best = first === 'failed' || second === 'failed' ? 'failed' : 'sent';
    expect(rows.rows).toEqual([{ message_ref: ra!.messageRef, status: best, failure_code: best === 'failed' ? 'INVALID_RECIPIENT' : null }]);
    expect(await new DeliveryStatusStore(admin, 'IL').latest(provider, vendorId)).toMatchObject({ messageId: vendorId, status: best });
  };

  it('A (sent) is held after its ref insert, B (failed) waits on it; released: one ref, one row, the same message_ref, final status failed', () => round('sent', 'failed'), 60_000);
  it('the reverse: A (failed) is held, B (sent) waits; released: one ref, one row, the same message_ref, final status failed (sent never downgrades)', () => round('failed', 'sent'), 60_000);
});

// TST-LED-001, TST-LED-002, TST-LED-003 against real Postgres (PGlite + db/migrations/ledger).
// The in-memory reference Ledger (@zuz/domain) is the oracle for the property test.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { DomainError, Ledger, uuidv7, type Currency, type Posting } from '@zuz/domain';
import { PostgresLedger } from './post.ts';
import type { SqlClient } from '../db.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { seedTransfer } from '../test-seed.ts';
import { TransferService } from '../transfers/service.ts';

let db: TestDatabase;
let ledger: PostgresLedger;
const acct: Record<string, string> = {};

beforeAll(async () => {
  db = await createTestDatabase();
  ledger = new PostgresLedger(db);
  for (const [name, type, currency] of [
    ['wallet:noa', 'wallet', 'USD'],
    ['wallet:dani', 'wallet', 'USD'],
    ['wallet:noa:ils', 'wallet', 'ILS'],
    ['partner_settlement', 'partner_settlement', 'USD'],
    ['partner_settlement:ils', 'partner_settlement', 'ILS'],
    ['fee_income', 'fee_income', 'USD'],
  ] as const) {
    const id = uuidv7();
    acct[name] = id;
    await db.query(`insert into ledger.account (id, owner_party_id, type, currency, normal_side) values ($1, $2, $3, $4, $5)`, [id, name.startsWith('wallet') ? uuidv7() : null, type, currency, type === 'wallet' ? 'C' : 'D']);
  }
}, 60_000);
afterAll(async () => db.close());

const p = (name: string, amountMinor: bigint, currency: Currency = 'USD'): Posting => ({ accountId: acct[name]!, currency, amountMinor });

describe('PostgresLedger.post()', () => {
  it('posts a balanced journal and materialises balances (REQ-LED-001)', async () => {
    const j = await ledger.post({ idempotencyKey: 'load-1', kind: 'load', postings: [p('partner_settlement', 10_000n), p('wallet:noa', -10_000n)] });
    expect(j.postings.length).toBe(2);
    expect(await ledger.balance(acct['wallet:noa']!, 'USD')).toBe(-10_000n);
    expect(await ledger.balance(acct['partner_settlement']!, 'USD')).toBe(10_000n);
  });

  it('rejects an unbalanced journal with UNBALANCED and writes nothing: +100 / −99 USD (TST-LED-001)', async () => {
    const before = await db.query<{ n: string }>('select count(*)::text as n from ledger.journal');
    await expect(ledger.post({ idempotencyKey: 'bad-1', kind: 'load', postings: [p('wallet:noa', 100n), p('partner_settlement', -99n)] })).rejects.toMatchObject({ code: 'UNBALANCED' });
    const after = await db.query<{ n: string }>('select count(*)::text as n from ledger.journal');
    expect(after.rows[0]!.n).toBe(before.rows[0]!.n);
    expect((await db.query('select 1 from ledger.journal where idempotency_key = $1', ['bad-1'])).rowCount).toBe(0);
  });

  it('the database trigger alone rejects an unbalanced journal, even bypassing post() (TST-LED-001)', async () => {
    const jid = uuidv7();
    await expect(
      db.transaction(async (tx) => {
        await tx.query(`insert into ledger.journal (id, idempotency_key, kind, effective_at) values ($1, 'raw-bad', 'x', now())`, [jid]);
        await tx.query(`insert into ledger.posting (journal_id, account_id, currency, amount_minor) values ($1, $2, 'USD', 5), ($1, $3, 'USD', -4)`, [jid, acct['wallet:noa'], acct['fee_income']]);
      }),
    ).rejects.toThrow(/UNBALANCED/);
    expect((await db.query('select 1 from ledger.journal where id = $1', [jid])).rowCount).toBe(0);
  });

  it('a journal must balance per currency, not across currencies', async () => {
    await expect(ledger.post({ idempotencyKey: 'xcur', kind: 'fx', postings: [p('wallet:noa', 100n, 'USD'), p('wallet:noa:ils', -100n, 'ILS')] })).rejects.toMatchObject({ code: 'UNBALANCED' });
    const ok = await ledger.post({
      idempotencyKey: 'fx-1',
      kind: 'fx',
      postings: [p('wallet:noa', 100n, 'USD'), p('partner_settlement', -100n, 'USD'), p('wallet:noa:ils', -371n, 'ILS'), p('partner_settlement:ils', 371n, 'ILS')],
      metadata: { fx_markup_bps: 75 },
    });
    expect(ok.postings.length).toBe(4);
  });

  it('the app role cannot UPDATE, DELETE or TRUNCATE ledger rows (TST-LED-002)', async () => {
    await db.asRole('club_app', async (app) => {
      await expect(app.query('update ledger.posting set amount_minor = 1')).rejects.toMatchObject({ code: '42501' });
      await expect(app.query('delete from ledger.journal')).rejects.toMatchObject({ code: '42501' });
      await expect(app.query('truncate ledger.posting')).rejects.toMatchObject({ code: '42501' });
      await expect(app.query('update ledger.account set currency = $1', ['ILS'])).rejects.toMatchObject({ code: '42501' });
      // What it may do: read and insert in ledger, and maintain the balance cache, which lives in ops.
      expect((await app.query('select count(*) from ledger.journal')).rowCount).toBe(1);
      await expect(app.query('update ops.account_balance set version = version')).resolves.toBeTruthy();
      // The cache is gone from the ledger schema altogether (T-0012): nothing there is updatable.
      expect((await app.query(`select count(*)::int as n from information_schema.tables where table_schema = 'ledger' and table_name = 'account_balance'`)).rows).toEqual([{ n: 0 }]);
      expect((await app.query(`select count(*)::int as n from information_schema.role_table_grants where grantee = 'club_app' and table_schema = 'ledger' and privilege_type in ('UPDATE','DELETE','TRUNCATE')`)).rows).toEqual([{ n: 0 }]);
    });
  });

  it('post() itself works under the app role (it only inserts and maintains the balance cache)', async () => {
    await db.asRole('club_app', async (app) => {
      const scoped = new PostgresLedger({ query: app.query, transaction: db.transaction });
      const j = await scoped.post({ idempotencyKey: 'as-app', kind: 'fee', postings: [p('wallet:noa', 50n), p('fee_income', -50n)] });
      expect(j.id).toBeTruthy();
    });
  });

  it('the same idempotency key returns the original journal, even with different postings (TST-LED-003)', async () => {
    const a = await ledger.post({ idempotencyKey: 'hook-evt-77', kind: 'load', postings: [p('partner_settlement', 2_500n), p('wallet:noa', -2_500n)] });
    const b = await ledger.post({ idempotencyKey: 'hook-evt-77', kind: 'load', postings: [p('partner_settlement', 9_999n), p('wallet:noa', -9_999n)] });
    expect(b.id).toBe(a.id);
    expect(b.postings).toEqual(a.postings);
    expect((await db.query('select 1 from ledger.journal where idempotency_key = $1', ['hook-evt-77'])).rowCount).toBe(1);
  });

  it('concurrent posts with one key produce exactly one journal', async () => {
    const input = { idempotencyKey: 'race-1', kind: 'load', postings: [p('partner_settlement', 1n), p('wallet:dani', -1n)] };
    const results = await Promise.all(Array.from({ length: 5 }, () => ledger.post(input)));
    expect(new Set(results.map((r) => r.id)).size).toBe(1);
  });

  it('reverses exactly once and restores balances (invariant 4)', async () => {
    const start = await ledger.balance(acct['wallet:dani']!, 'USD');
    const j = await ledger.post({ idempotencyKey: 'p2p-9', kind: 'p2p', postings: [p('wallet:dani', 700n), p('wallet:noa', -700n)] });
    expect(await ledger.balance(acct['wallet:dani']!, 'USD')).toBe(start + 700n);
    const r = await ledger.reverse(j.id, 'rev-p2p-9');
    expect(r.reversesId).toBe(j.id);
    expect(await ledger.balance(acct['wallet:dani']!, 'USD')).toBe(start);
    await expect(ledger.reverse(j.id, 'rev-p2p-9-again')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await ledger.reverse(j.id, 'rev-p2p-9')).id).toBe(r.id);
  });

  it('a reversal belongs to the original\'s transfer and is dated when it is posted, not backdated, unless the caller names a time (T-0552)', async () => {
    const transferId = uuidv7();
    await db.query(
      `insert into ops.transfer (id, idempotency_key, kind, to_party_id, amount_minor, currency, state, market, created_at, updated_at) values ($1, $2, 'p2p', $1, 500, 'USD', 'settled', 'IL', now(), now())`,
      [transferId, `seed-rev-${transferId}`],
    );
    const when = new Date('2026-10-01T08:00:00Z');
    const j = await ledger.post({ idempotencyKey: 'rev-t-1', kind: 'p2p', transferId, effectiveAt: when, postings: [p('wallet:dani', 500n), p('wallet:noa', -500n)] });
    const r = await ledger.reverse(j.id, 'rev-t-1:reversal');
    expect(r).toMatchObject({ kind: 'reversal', reversesId: j.id, transferId });
    // Posted now: a statement for the original's month is not rewritten by the correction.
    expect(r.effectiveAt).not.toBe(when.toISOString());
    expect(Date.parse(r.effectiveAt)).toBeGreaterThan(when.getTime());
    // A caller's own time wins; a replay answers the same reversal.
    const later = new Date('2026-11-02T08:00:00Z');
    const j2 = await ledger.post({ idempotencyKey: 'rev-t-2', kind: 'p2p', transferId, effectiveAt: when, postings: [p('wallet:dani', 40n), p('wallet:noa', -40n)] });
    const r2 = await ledger.reverse(j2.id, 'rev-t-2:reversal', { effectiveAt: later });
    expect(r2.effectiveAt).toBe(later.toISOString());
    expect((await ledger.reverse(j2.id, 'rev-t-2:reversal')).id).toBe(r2.id);
    const again = await ledger.reverse(j2.id, 'rev-t-2:reversal', { effectiveAt: new Date('2026-12-24T00:00:00Z') });
    expect(again).toMatchObject({ id: r2.id, effectiveAt: later.toISOString() }); // a replay keeps the first time
    // A journal with no transfer reverses with none.
    const j3 = await ledger.post({ idempotencyKey: 'rev-t-3', kind: 'p2p', postings: [p('wallet:dani', 5n), p('wallet:noa', -5n)] });
    expect((await ledger.reverse(j3.id, 'rev-t-3:reversal')).transferId).toBeUndefined();
    expect((await ledger.totals()).get('USD')).toBe(0n);
  });

  it('validates before touching the database: zero legs, single leg, unknown reversal target', async () => {
    await expect(ledger.post({ idempotencyKey: 'z', kind: 'x', postings: [p('wallet:noa', 0n), p('fee_income', 0n)] })).rejects.toBeInstanceOf(DomainError);
    await expect(ledger.post({ idempotencyKey: 's', kind: 'x', postings: [p('wallet:noa', 1n)] })).rejects.toMatchObject({ code: 'UNBALANCED' });
    await expect(ledger.reverse(uuidv7(), 'r')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('matches the reference ledger on random balanced journals and keeps system totals at zero (invariant 1)', async () => {
    const names = ['wallet:noa', 'wallet:dani', 'partner_settlement', 'fee_income'];
    const balanced = fc
      .array(fc.tuple(fc.constantFrom(...names), fc.bigInt({ min: 1n, max: 10n ** 9n }), fc.boolean()), { minLength: 1, maxLength: 4 })
      .map((legs) => {
        const out: Posting[] = legs.map(([n, amt, debit]) => p(n, debit ? amt : -amt));
        const total = out.reduce((s, x) => s + x.amountMinor, 0n);
        if (total !== 0n) out.push(p('partner_settlement', -total));
        return out;
      })
      .filter((legs) => new Set(legs.map((l) => l.accountId)).size === legs.length); // one posting per account per journal (unique constraint)
    const reference = new Ledger();
    const seed = Date.now();
    const deltas = new Map<string, bigint>();
    await fc.assert(
      fc.asyncProperty(fc.array(balanced, { minLength: 1, maxLength: 6 }), async (journals) => {
        for (const postings of journals) {
          const key = `prop-${seed}-${Math.random()}`;
          const a = reference.post({ idempotencyKey: key, kind: 'prop', postings });
          const b = await ledger.post({ idempotencyKey: key, kind: 'prop', postings });
          expect(b.postings.map((x) => x.amountMinor)).toEqual(a.postings.map((x) => x.amountMinor));
          for (const x of postings) deltas.set(x.accountId, (deltas.get(x.accountId) ?? 0n) + x.amountMinor);
        }
      }),
      { numRuns: 15 },
    );
    for (const [c, t] of await ledger.totals()) expect(t, `total for ${c}`).toBe(0n);
    for (const n of names) expect(reference.balance(acct[n]!, 'USD')).toBe(deltas.get(acct[n]!) ?? 0n);
  }, 60_000);

  it('account_balance equals the sum of postings for every account (invariant 2, the nightly proof query)', async () => {
    const breaks = await db.query(
      `select b.account_id from ops.account_balance b
         join (select account_id, coalesce(sum(amount_minor),0) as s from ledger.posting group by account_id) s using (account_id)
        where b.balance_minor <> s.s`,
    );
    expect(breaks.rows).toEqual([]);
  });
});

describe('PostgresLedger per-call guard (T-1232)', () => {
  const journals = async () => Number((await db.query<{ n: string }>('select count(*)::text as n from ledger.journal')).rows[0]!.n);
  const postings = async () => Number((await db.query<{ n: string }>('select count(*)::text as n from ledger.posting')).rows[0]!.n);
  const gate = () => {
    let open!: () => void;
    const opened = new Promise<void>((r) => { open = r; });
    return { opened, open };
  };
  const ticks = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
  const pair = (n: bigint) => [p('wallet:dani', n), p('wallet:noa', -n)];

  it('a guard that throws writes no journal, posting or balance and reaches the caller unchanged', async () => {
    const [j0, p0, b0] = [await journals(), await postings(), await ledger.balance(acct['wallet:dani']!, 'USD')];
    const err = await ledger.post({ idempotencyKey: 'guard-throw-1', kind: 'load', postings: pair(40n) }, async () => { throw new DomainError('IDEMPOTENCY_CONFLICT', 'refused', { y: 2 }); }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', extra: { y: 2 } });
    expect([await journals(), await postings(), await ledger.balance(acct['wallet:dani']!, 'USD')]).toEqual([j0, p0, b0]);
  });

  it('UNBALANCED is refused before the guard runs (TST-LED-001)', async () => {
    let calls = 0;
    await expect(ledger.post({ idempotencyKey: 'guard-unbal-1', kind: 'load', postings: [p('wallet:dani', 100n), p('wallet:noa', -99n)] }, async () => { calls++; })).rejects.toMatchObject({ code: 'UNBALANCED' });
    expect(calls).toBe(0);
  });

  // PGlite has one connection and runs whole transactions one at a time, so the ordering tests here show the queue, not
  // `for update`: they would also pass with the guard ahead of the row lock, and the guarded-race count holds only because
  // transactions serialise. The real row lock and the unique-violation path of a true race need a real-Postgres check (a desktop follow-up).
  it('a replayed key answers its first journal and the guard is called zero times; two guarded posts of one key make one journal (TST-LED-003)', async () => {
    const input = { idempotencyKey: 'guard-replay-1', kind: 'load', postings: pair(7n) };
    let calls = 0;
    const first = await ledger.post(input, async () => { calls++; });
    expect(calls).toBe(1);
    const again = await ledger.post(input, async () => { calls++; });
    expect(again.id).toBe(first.id);
    expect(calls).toBe(1);
    const race = { idempotencyKey: 'guard-replay-2', kind: 'load', postings: pair(9n) };
    const [a, b] = await Promise.all([ledger.post(race, async () => { calls++; }), ledger.post(race, async () => { calls++; })]);
    expect(a.id).toBe(b.id);
    expect((await db.query('select 1 from ledger.journal where idempotency_key = $1', ['guard-replay-2'])).rowCount).toBe(1);
    expect(calls).toBe(2);
  });

  it('reverse takes the same guard: refusal writes nothing, a replay skips it, no guard behaves as before', async () => {
    const j = await ledger.post({ idempotencyKey: 'guard-rev-orig', kind: 'p2p', postings: pair(33n) });
    const before = await journals();
    await expect(ledger.reverse(j.id, 'guard-rev-1', { guard: async () => { throw new DomainError('IDEMPOTENCY_CONFLICT', 'no'); } })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await journals()).toBe(before);
    let calls = 0;
    const r = await ledger.reverse(j.id, 'guard-rev-1', { guard: async () => { calls++; } });
    expect(r.reversesId).toBe(j.id);
    expect((await ledger.reverse(j.id, 'guard-rev-1', { guard: async () => { calls++; } })).id).toBe(r.id);
    expect(calls).toBe(1);
  });

  describe('the T-1233 shape: lock a transfer row, read a journal by key', () => {
    const setup = async (state: string) => {
      const id = uuidv7();
      await seedTransfer(db, { id, kind: 'fx', state, market: 'IL', at: new Date('2026-11-01T10:00:00Z') });
      const orig = await ledger.post({ idempotencyKey: `shape-orig-${id}`, kind: 'fx', postings: pair(11n) });
      const guard = async (tx: SqlClient) => {
        const t = await tx.query<{ state: string }>('select state from ops.transfer where id = $1 for update', [id]);
        if (t.rows[0]?.state !== 'failed') throw new DomainError('IDEMPOTENCY_CONFLICT', 'transfer is not failed');
        const s = await tx.query('select 1 from ledger.journal where idempotency_key = $1', [`${id}:settle`]);
        if (s.rowCount > 0) throw new DomainError('IDEMPOTENCY_CONFLICT', 'settled');
      };
      return { id, orig, guard };
    };

    it('is refused while submitted, posts once failed, and is refused again once the settle journal exists', async () => {
      const { id, orig, guard } = await setup('submitted');
      await expect(ledger.reverse(orig.id, `${id}:r1`, { guard })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      await new TransferService(db).apply(id, 'fail', new Date(), { failureCode: 'x' });
      const r = await ledger.reverse(orig.id, `${id}:r1`, { guard });
      expect(r.reversesId).toBe(orig.id);
      const orig2 = await ledger.post({ idempotencyKey: `shape-orig2-${id}`, kind: 'fx', postings: pair(12n) });
      await ledger.post({ idempotencyKey: `${id}:settle`, kind: 'fx', postings: pair(1n) });
      await expect(ledger.reverse(orig2.id, `${id}:r2`, { guard })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    });

    it('waits for an apply holding the same row and then sees the state it committed', async () => {
      const { id, orig, guard } = await setup('submitted');
      const g = gate();
      let entered!: () => void;
      const inGuard = new Promise<void>((r) => { entered = r; });
      const applying = new TransferService(db).apply(id, 'fail', new Date(), { failureCode: 'x', guard: async () => { entered(); await g.opened; } });
      await inGuard;
      let done = false;
      const reversing = ledger.reverse(orig.id, `${id}:r1`, { guard }).then((r) => { done = true; return r; });
      await ticks();
      expect(done).toBe(false);
      g.open();
      await applying;
      expect((await reversing).reversesId).toBe(orig.id);
    });
  });
});

// TST-PAY-001: the one-leg per-diem driver (T-1284), driven directly with kind `allowance`, over the MemberAccountSimulator and PGlite.
// The port is spied on to count calls. Money asserts compare bigint.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DomainError, money, uuidv7 } from '@zuz/domain';
import { MemberAccountError, MemberAccountSimulator, type MoveInput, type MoveResult } from '@zuz/ports';
import { refOf } from '../ops/external-ref.ts';
import { getMarker } from '../ops/workflow-marker.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import { legMemo, MAX_MEMO, PAYMENT_REF, PerDiemLeg, REJECTION_MARKER, type PerDiemLegSpec } from './per-diem-leg.ts';

const NOW = new Date('2026-12-08T09:00:00Z');
const PROVIDER = 'crowded';
const usd = (minor: bigint) => money(minor, 'USD');

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(() => db.close());

class SpySim extends MemberAccountSimulator {
  moves: { input: MoveInput; key: string }[] = [];
  statusReads: string[] = [];
  override: ((key: string) => MoveResult | Error | undefined) | undefined;
  override async move(input: MoveInput, key: string): Promise<MoveResult> {
    this.moves.push({ input, key });
    const o = this.override?.(key);
    if (o instanceof Error) throw o;
    if (o) return o;
    return super.move(input, key);
  }
  override async moveStatus(ref: string) {
    this.statusReads.push(ref);
    return super.moveStatus(ref);
  }
}
const sim = new SpySim();
let n = 0;

interface World {
  key: string;
  home: string;
  account: string;
  party: string;
  transfers: TransferService;
  stuckCalls: { why: string; ids: string[] }[];
  spec: (o?: Partial<PerDiemLegSpec>) => PerDiemLegSpec;
}

/** A home holding `funds` and one student per-diem, and a spec for an `allowance` leg from the home to that per-diem. */
async function world(funds = 10_000n): Promise<World> {
  sim.moves = [];
  sim.statusReads = [];
  sim.override = undefined;
  const k = ++n;
  const home = `h:legchap${k}`;
  const subject = uuidv7(NOW);
  const opened = await sim.openAccount({ subjectId: subject, homeRef: home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415557${String(1000 + k)}` } }, `open-${subject}`);
  if (!('accountRef' in opened)) throw new Error('no account');
  if (funds > 0n) sim.fundHome(home, usd(funds));
  sim.moves = [];
  const party = uuidv7(NOW);
  const transfers = new TransferService(db);
  const key = `leg-${k}-${uuidv7(NOW)}:in`;
  const stuckCalls: { why: string; ids: string[] }[] = [];
  const spec = (o: Partial<PerDiemLegSpec> = {}): PerDiemLegSpec => ({
    db,
    transfers,
    provider: PROVIDER,
    port: async () => sim,
    key,
    kind: 'allowance',
    memo: legMemo(key),
    note: 'leg-test',
    amount: usd(2_500n),
    toPartyId: party,
    refs: async () => ({ fromRef: home, toRef: opened.accountRef }),
    stuck: async (why, ids) => {
      stuckCalls.push({ why, ids });
    },
    now: NOW,
    ...o,
  });
  return { key, home, account: opened.accountRef, party, transfers, stuckCalls, spec };
}

const run = (s: PerDiemLegSpec) => new PerDiemLeg(s).run();
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof DomainError) return e;
    throw e;
  }
  throw new Error('expected a DomainError');
};
const bal = async (acct: string) => (await sim.account(acct)).balance.minor;

describe('the one-leg per-diem driver (T-1284)', () => {
  it('sent settles the transfer of kind allowance and stores the payment ref', async () => {
    const w = await world();
    const r = await run(w.spec());
    expect(r.state).toBe('settled');
    const t = (await w.transfers.byKey(w.key))!;
    expect(t.state).toBe('settled');
    expect(t.kind).toBe('allowance');
    expect(t.amount.minor).toBe(2_500n);
    expect(await refOf(db, PAYMENT_REF, t.id, PROVIDER)).toBeDefined();
    expect(sim.moves).toHaveLength(1);
    expect(sim.moves[0]!.key).toBe(w.key);
    expect(sim.moves[0]!.input).toMatchObject({ fromRef: w.home, toRef: w.account, amount: usd(2_500n), memo: w.key });
    expect(await bal(w.account)).toBe(2_500n);
    // A replay reads the row: no port call at all.
    expect((await run(w.spec())).state).toBe('settled');
    expect(sim.moves).toHaveLength(1);
    expect(sim.statusReads).toHaveLength(0);
  });

  it('pending leaves the transfer submitted; a second call with the same key asks moveStatus, never move', async () => {
    const w = await world();
    sim.pendingPayment(w.key);
    const first = await run(w.spec());
    expect(first.state).toBe('pending');
    expect((await w.transfers.byKey(w.key))!.state).toBe('submitted');
    expect(sim.moves).toHaveLength(1);
    const second = await run(w.spec());
    expect(second.state).toBe('settled');
    expect(sim.moves).toHaveLength(1);
    expect(sim.statusReads).toHaveLength(1);
    expect(await bal(w.account)).toBe(2_500n);
    expect(w.stuckCalls).toEqual([]);
  });

  it('a rejection writes the marker and fails the transfer with that code; a replay makes no port call', async () => {
    const w = await world(0n);
    sim.override = () => ({ status: 'rejected', reason: 'INSUFFICIENT_FUNDS' });
    const r = await run(w.spec());
    expect(r).toMatchObject({ state: 'rejected', reason: 'INSUFFICIENT_FUNDS' });
    const t = (await w.transfers.byKey(w.key))!;
    expect(t).toMatchObject({ state: 'failed', failureCode: 'INSUFFICIENT_FUNDS' });
    expect(await getMarker(db, REJECTION_MARKER, t.id)).toBe('INSUFFICIENT_FUNDS');
    expect(sim.moves).toHaveLength(1);
    expect((await run(w.spec())).state).toBe('rejected');
    expect(sim.moves).toHaveLength(1);
    expect(sim.statusReads).toHaveLength(0);
  });

  it('refine turns the first rejection into the stored failure code', async () => {
    const w = await world();
    sim.override = () => ({ status: 'rejected', reason: 'ACCOUNT_FROZEN' });
    const r = await run(w.spec({ refine: async () => 'REJECTED_UNVERIFIED' }));
    expect(r).toMatchObject({ state: 'rejected', reason: 'REJECTED_UNVERIFIED' });
    expect((await w.transfers.byKey(w.key))!.failureCode).toBe('REJECTED_UNVERIFIED');
  });

  it('holdOnRejection puts the transfer on hold instead of failing it', async () => {
    const w = await world();
    sim.override = () => ({ status: 'rejected', reason: 'ACCOUNT_CLOSED' });
    const r = await run(w.spec({ holdOnRejection: true }));
    expect(r.state).toBe('held');
    const t = (await w.transfers.byKey(w.key))!;
    expect(t.state).not.toBe('failed');
    expect(t.state).not.toBe('settled');
    expect(t.failureCode).toBe('ACCOUNT_CLOSED');
    expect(sim.moves).toHaveLength(1);
    // A replay finds a leg a person owns and calls nobody.
    expect((await run(w.spec({ holdOnRejection: true }))).state).toBe('held');
    expect(sim.moves).toHaveLength(1);
  });

  it('an existing transfer with a different kind, note, amount or party is IDEMPOTENCY_CONFLICT with no port call', async () => {
    const w = await world();
    await w.transfers.create({ idempotencyKey: w.key, kind: 'allowance', toPartyId: w.party, amount: usd(2_500n), note: 'leg-test' }, NOW);
    const variants: Partial<PerDiemLegSpec>[] = [{ kind: 'p2p' }, { note: 'other-note' }, { amount: usd(2_501n) }, { toPartyId: uuidv7(NOW) }, { fromPartyId: uuidv7(NOW) }];
    for (const v of variants) {
      expect((await code(run(w.spec(v)))).code).toBe('IDEMPOTENCY_CONFLICT');
    }
    expect(sim.moves).toHaveLength(0);
    expect((await w.transfers.byKey(w.key))!.state).toBe('created');
  });

  it('PROVIDER_UNAVAILABLE older than stuckAfterMs calls the caller stuck callback once; a young one does not', async () => {
    const w = await world();
    sim.override = () => new MemberAccountError('PROVIDER_UNAVAILABLE', 'down');
    expect((await code(run(w.spec({ stuckAfterMs: 60_000 })))).code).toBe('PROVIDER_UNAVAILABLE');
    expect(w.stuckCalls).toEqual([]);
    expect((await w.transfers.byKey(w.key))!.state).toBe('submitted');
    const later = new Date(NOW.getTime() + 120_000);
    expect((await code(run(w.spec({ stuckAfterMs: 60_000, now: later })))).code).toBe('PROVIDER_UNAVAILABLE');
    const t = (await w.transfers.byKey(w.key))!;
    expect(w.stuckCalls).toEqual([{ why: 'provider_unavailable', ids: [t.id] }]);
    expect(await bal(w.account)).toBe(0n);
  });

  it('a port error a retry cannot cure calls stuck and leaves the leg submitted', async () => {
    const w = await world();
    sim.override = () => new MemberAccountError('IDEMPOTENCY_CONFLICT', 'vendor words');
    expect((await code(run(w.spec()))).code).toBe('IDEMPOTENCY_CONFLICT');
    expect(w.stuckCalls.map((c) => c.why)).toEqual(['port_refused']);
    expect((await w.transfers.byKey(w.key))!.state).toBe('submitted');
  });

  it('legMemo (T-1291): a real 94-character allowance key fits and is stable; a key that fit keeps its memo; a long tail is folded into the digest', () => {
    const real = `allowance:${uuidv7()}:2026-12-10:${uuidv7()}`;
    expect(real.length).toBe(94);
    const memo = legMemo(real);
    expect(memo.length).toBeLessThanOrEqual(MAX_MEMO);
    expect(memo).toMatch(/^pd-[0-9a-f]{40}:[0-9a-f-]{36}$/);
    expect(legMemo(real)).toBe(memo);
    expect(legMemo(`allowance:${uuidv7()}:2026-12-10:${real.slice(-36)}`)).not.toBe(memo);
    const fits = `allowance:wf-1:2026-12-10:${'a'.repeat(30)}`;
    expect(fits.length).toBeLessThanOrEqual(MAX_MEMO);
    expect(legMemo(fits)).toBe(fits);
    const longTail = `${'x'.repeat(40)}:${'y'.repeat(70)}`;
    const folded = legMemo(longTail);
    expect(folded.length).toBeLessThanOrEqual(MAX_MEMO);
    expect(folded).toMatch(/^pd-[0-9a-f]{64}$/);
    expect(legMemo(`${'x'.repeat(40)}:${'z'.repeat(70)}`)).not.toBe(folded);
  });

  it('a key over 80 characters gets the digest memo, within 80 characters, and the port key stays the full key', async () => {
    const w = await world();
    const key = `${'x'.repeat(100)}:in`;
    expect(key.length).toBeGreaterThan(MAX_MEMO);
    const memo = legMemo(key);
    expect(memo.length).toBeLessThanOrEqual(MAX_MEMO);
    expect(memo).toMatch(/^pd-[0-9a-f]{48}:in$/);
    expect(legMemo(`${'x'.repeat(100)}:out`)).not.toBe(memo);
    expect(legMemo('short-key:in')).toBe('short-key:in');
    expect((await run(w.spec({ key, memo }))).state).toBe('settled');
    expect(sim.moves[0]!.key).toBe(key);
    expect(sim.moves[0]!.input.memo).toBe(memo);
  });

  it('with the payment ref already stored it never resolves refs', async () => {
    const w = await world();
    sim.pendingPayment(w.key);
    await run(w.spec());
    const t = (await w.transfers.byKey(w.key))!;
    expect(await refOf(db, PAYMENT_REF, t.id, PROVIDER)).toBeDefined();
    let asked = 0;
    const r = await run(w.spec({ refs: async () => { asked += 1; throw new Error('not needed'); } }));
    expect(r.state).toBe('settled');
    expect(asked).toBe(0);
  });
});

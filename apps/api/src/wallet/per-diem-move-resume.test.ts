// TST-PAY-012 `resumePerDiemMoves` (T-1324, REQ-PAY-012): drives the moves T-1321 selects to an end under the same leg keys, with exactly one open
// case per move a person must look at. PGlite, the SpySim pattern of per-diem-move.test.ts over the MemberAccountSimulator, moves started
// through `runPerDiemMove` so the rows are real, and an injected clock. Each test gets its own database, because the pass reads every
// unfinished move of the market. Money asserts compare bigint. PGlite runs one transaction at a time, so the advisory lock itself is proven on
// real Postgres only (the race below is driven by a held port call and shows the claim's re-read, not the lock).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DomainError, money, uuidv7 } from '@zuz/domain';
import { MemberAccountError, MemberAccountSimulator, type MoveInput, type MoveResult, type MoveStatusView } from '@zuz/ports';
import { StaticFlags } from '../billing/capabilities.ts';
import { linkRef } from '../ops/external-ref.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { HELD_WITHOUT_CASE_SQL, MOVE_PAST_HORIZON_SQL, MOVE_RESUME_SQL, RESUME_CASE_PREFIX } from './per-diem-move-select.ts';
import { RESUME_BLOCKED_CASE, resumeBlockedKey, resumePerDiemMoves } from './per-diem-move-resume.ts';
import { legKey, runPerDiemMove, stuckCaseKey, STUCK_CASE, type PerDiemMoveDeps } from './per-diem-move.ts';

const NOW = new Date('2026-12-08T09:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const PROVIDER = 'crowded';
const usd = (minor: bigint) => money(minor, 'USD');
const at = (ms: number) => new Date(NOW.getTime() + ms);

let db: TestDatabase;
beforeEach(async () => {
  db = await createTestDatabase();
  sim = new SpySim();
}, 60_000);
afterEach(() => db.close());

class SpySim extends MemberAccountSimulator {
  moves: { input: MoveInput; key: string }[] = [];
  statusReads: string[] = [];
  before: ((key: string) => void) | undefined;
  override: ((key: string) => MoveResult | Error | undefined) | undefined;
  /** Runs when a `move` is entered, and its promise is awaited before the vendor answers (the race holds the first call here). */
  gate: ((key: string) => Promise<void> | undefined) | undefined;
  override async move(input: MoveInput, key: string): Promise<MoveResult> {
    this.moves.push({ input, key });
    await this.gate?.(key);
    this.before?.(key);
    const o = this.override?.(key);
    if (o instanceof Error) throw o;
    if (o) return o;
    return super.move(input, key);
  }
  statusOverride: (() => MoveStatusView) | undefined;
  override async moveStatus(ref: string) {
    this.statusReads.push(ref);
    return this.statusOverride?.() ?? super.moveStatus(ref);
  }
  calls() {
    return this.moves.length + this.statusReads.length;
  }
  reset() {
    this.moves = [];
    this.statusReads = [];
    this.before = undefined;
    this.override = undefined;
    this.statusOverride = undefined;
    this.gate = undefined;
  }
}
let sim = new SpySim();
let n = 0;
/** Each institution's home, so one deps serves every world of a test. */
const homes = new Map<string, string>();

/** A transfer service whose `create` throws a plain Error for one key, as a crash between two legs would. */
class CrashingTransfers extends TransferService {
  crashOn: string | undefined;
  override async create(...a: Parameters<TransferService['create']>) {
    if (a[0].idempotencyKey === this.crashOn) throw new Error('process crashed');
    return super.create(...a);
  }
}

interface World {
  wf: string;
  sender: string;
  recipient: string;
  senderAccount: string;
  recipientAccount: string;
  home: string;
  deps: PerDiemMoveDeps;
  input: { workflowId: string; senderEnrolmentId: string; recipientEnrolmentId: string; amount: ReturnType<typeof usd> };
}

/** A fresh institution with its own home, two students with per-diems, the sender holding $100.00. */
async function world(o: { stuckAfterMs?: number; transfers?: TransferService } = {}): Promise<World> {
  sim.reset();
  const k = ++n;
  const home = `h:chap${k}`;
  const inst = uuidv7(NOW);
  homes.set(inst, home);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [inst]);
  const mk = async (i: number) => {
    const id = uuidv7(NOW);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [id, inst, uuidv7(NOW)]);
    const opened = await sim.openAccount({ subjectId: id, homeRef: home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415556${String(1000 + k * 10 + i)}` } }, `open-${id}`);
    if (!('accountRef' in opened)) throw new Error('no account');
    await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: id, provider: PROVIDER, externalId: opened.accountRef });
    return { id, account: opened.accountRef };
  };
  const s = await mk(1);
  const r = await mk(2);
  sim.credit(s.account, usd(10_000n));
  sim.reset();
  const wf = `wf-${k}-${uuidv7(NOW)}`;
  const deps: PerDiemMoveDeps = {
    db,
    flags: new StaticFlags(undefined, { 'p2p.enabled': true, 'wallet.perDiem': true }),
    transfers: o.transfers ?? new TransferService(db),
    port: sim,
    provider: PROVIDER,
    homeOf: async (institutionId) => homes.get(institutionId),
    ...(o.stuckAfterMs !== undefined ? { stuckAfterMs: o.stuckAfterMs } : {}),
  };
  return { wf, sender: s.id, recipient: r.id, senderAccount: s.account, recipientAccount: r.account, home, deps, input: { workflowId: wf, senderEnrolmentId: s.id, recipientEnrolmentId: r.id, amount: usd(2_500n) } };
}

const start = (w: World, now = NOW) => runPerDiemMove(w.deps, w.input, now);
const pass = (w: World, ms: number, opts: Parameters<typeof resumePerDiemMoves>[2] = {}) => resumePerDiemMoves(w.deps, at(ms), opts);
const bal = async (acct: string) => (await sim.account(acct)).balance.minor;
const states = async (wf: string) =>
  (await db.query<{ idempotency_key: string; state: string }>(`select idempotency_key, state from ops.transfer where idempotency_key like $1 order by idempotency_key`, [`${wf}:%`])).rows.map((r) => [r.idempotency_key.split(':').pop(), r.state]);
const cases = async () => (await db.query<{ kind: string; dedupe_key: string; severity: string; status: string; payload: Record<string, unknown> }>(`select kind, dedupe_key, severity, status, payload from ops.case order by dedupe_key`)).rows;
const kinds = async () => (await cases()).map((c) => c.kind);
const journals = async () => Number((await db.query<{ n: string }>(`select count(*) as n from ledger.journal`)).rows[0]!.n);
const transferCount = async () => Number((await db.query<{ n: string }>(`select count(*) as n from ops.transfer`)).rows[0]!.n);
const empty = { held: 0, settled: 0, failed: 0, pending: 0, stuck: 0, blocked: 0, pastHorizon: 0, errors: 0 };
const counts = (r: Awaited<ReturnType<typeof resumePerDiemMoves>>) => {
  const { next: _n, fault: _f, ...rest } = r;
  return rest;
};

/** A first leg written as PerDiemLeg writes it, for the rows the workflow itself would never leave: a bad key, a bad note. */
async function rawOut(key: string, note: string, now = NOW): Promise<string> {
  const svc = new TransferService(db);
  const t = await svc.create({ idempotencyKey: key, kind: 'p2p', fromPartyId: uuidv7(NOW), amount: usd(2_500n), note }, now);
  await svc.apply(t.id, 'submit', now);
  return t.id;
}
const goodNote = () => `pdm1:${uuidv7(NOW)}:${uuidv7(NOW)}:h=0123456789abcdef`;

describe('resumePerDiemMoves (T-1324)', () => {
  it('the acceptance case: out pending and the caller gone, then sent: one moveStatus on out, ONE move for in, both settled, the journal count unchanged; a second pass calls nothing', async () => {
    const w = await world();
    sim.pendingPayment(legKey(w.wf, 'out'));
    expect((await start(w)).status).toBe('pending');
    const journalsBefore = await journals();
    sim.moves = [];
    sim.statusReads = [];
    const r = await pass(w, 6 * MIN);
    expect(counts(r)).toEqual({ ...empty, settled: 1 });
    expect(r.next).toBeUndefined();
    expect(r.fault).toBeUndefined();
    expect(sim.statusReads).toHaveLength(1);
    expect(sim.moves.map((m) => m.key)).toEqual([legKey(w.wf, 'in')]);
    expect(sim.moves[0]!.input.amount).toEqual(usd(2_500n));
    expect(await states(w.wf)).toEqual([['in', 'settled'], ['out', 'settled']]);
    expect(await journals()).toBe(journalsBefore);
    expect(await bal(w.senderAccount)).toBe(7_500n);
    expect(await bal(w.recipientAccount)).toBe(2_500n);
    expect(await cases()).toEqual([]);
    const calls = sim.calls();
    expect(counts(await pass(w, 7 * MIN))).toEqual(empty);
    expect(sim.calls()).toBe(calls);
  });

  it('the recipient was frozen meanwhile: in is rejected, undo runs once, the sender is whole, the count is failed', async () => {
    const w = await world();
    sim.pendingPayment(legKey(w.wf, 'out'));
    await start(w);
    sim.moves = [];
    sim.before = (key) => {
      if (key === legKey(w.wf, 'in')) sim.setStatus(w.recipientAccount, 'frozen');
    };
    expect(counts(await pass(w, 6 * MIN))).toEqual({ ...empty, failed: 1 });
    expect(sim.moves.map((m) => m.key)).toEqual([legKey(w.wf, 'in'), legKey(w.wf, 'undo')]);
    expect(await states(w.wf)).toEqual([['in', 'failed'], ['out', 'settled'], ['undo', 'settled']]);
    expect(await bal(w.senderAccount)).toBe(10_000n);
    expect(await bal(w.recipientAccount)).toBe(0n);
    expect(await cases()).toEqual([]);
  });

  it('the first leg was rejected while the caller was away: out failed, counted failed, no case (INSUFFICIENT_FUNDS, and ACCOUNT_FROZEN confirmed by account)', async () => {
    for (const reason of ['INSUFFICIENT_FUNDS', 'ACCOUNT_FROZEN'] as const) {
      const w = await world();
      sim.pendingPayment(legKey(w.wf, 'out'));
      await start(w);
      sim.statusOverride = () => ({ status: 'rejected', reason });
      if (reason === 'ACCOUNT_FROZEN') sim.setStatus(w.senderAccount, 'frozen');
      sim.moves = [];
      expect(counts(await pass(w, 6 * MIN))).toEqual({ ...empty, failed: 1 });
      expect(await states(w.wf)).toEqual([['out', 'failed']]);
      expect(sim.moves).toHaveLength(0);
      expect(await cases()).toEqual([]);
    }
  });

  it('a rejection the account does not explain is failed, and only the workflow own stuck case exists', async () => {
    const w = await world();
    sim.pendingPayment(legKey(w.wf, 'out'));
    await start(w);
    sim.statusOverride = () => ({ status: 'rejected', reason: 'ACCOUNT_FROZEN' });
    expect(counts(await pass(w, 6 * MIN))).toEqual({ ...empty, failed: 1 });
    expect(await kinds()).toEqual([STUCK_CASE]);
  });

  it('crash between legs: out settled and no in sends in once; in failed and no undo runs undo once', async () => {
    const crashing = new CrashingTransfers(db);
    const w = await world({ transfers: crashing });
    crashing.crashOn = legKey(w.wf, 'in');
    await expect(start(w)).rejects.toThrow('process crashed');
    expect(await states(w.wf)).toEqual([['out', 'settled']]);
    crashing.crashOn = undefined;
    sim.moves = [];
    expect(counts(await pass(w, 6 * MIN))).toEqual({ ...empty, settled: 1 });
    expect(sim.moves.map((m) => m.key)).toEqual([legKey(w.wf, 'in')]);
    expect(await states(w.wf)).toEqual([['in', 'settled'], ['out', 'settled']]);

    const x = await world({ transfers: crashing });
    crashing.crashOn = legKey(x.wf, 'undo');
    sim.before = (key) => {
      if (key === legKey(x.wf, 'in')) sim.setStatus(x.recipientAccount, 'frozen');
    };
    await expect(start(x)).rejects.toThrow('process crashed');
    expect(await states(x.wf)).toEqual([['in', 'failed'], ['out', 'settled']]);
    crashing.crashOn = undefined;
    sim.reset();
    expect(counts(await pass(x, 6 * MIN))).toEqual({ ...empty, failed: 1 });
    expect(sim.moves.map((m) => m.key)).toEqual([legKey(x.wf, 'undo')]);
    expect(await bal(x.senderAccount)).toBe(10_000n);
    expect(await cases()).toEqual([]);
  });

  it('flags turned off after the first leg: the pass still finishes the move', async () => {
    const w = await world();
    sim.pendingPayment(legKey(w.wf, 'out'));
    await start(w);
    w.deps.flags = new StaticFlags(undefined, { 'p2p.enabled': false, 'wallet.perDiem': false });
    expect(counts(await pass(w, 6 * MIN))).toEqual({ ...empty, settled: 1 });
    expect(await bal(w.recipientAccount)).toBe(2_500n);
  });

  it('a transient outage is pending: no case, the leg stays submitted; after 24 hours the workflow opens its stuck case once and the count is stuck, with no resume-blocked case', async () => {
    const w = await world();
    sim.override = () => new MemberAccountError('PROVIDER_UNAVAILABLE', 'Simulated outage');
    await expect(start(w)).rejects.toBeInstanceOf(DomainError);
    expect(await states(w.wf)).toEqual([['out', 'submitted']]);
    expect(counts(await pass(w, 6 * MIN))).toEqual({ ...empty, pending: 1 });
    expect(await states(w.wf)).toEqual([['out', 'submitted']]);
    expect(await cases()).toEqual([]);
    expect(counts(await pass(w, 25 * HOUR))).toEqual({ ...empty, stuck: 1 });
    expect(await kinds()).toEqual([STUCK_CASE]);
    expect(counts(await pass(w, 26 * HOUR))).toEqual({ ...empty, stuck: 1 });
    expect(await kinds()).toEqual([STUCK_CASE]);
    expect(await states(w.wf)).toEqual([['out', 'submitted']]);
  });

  it('a leg still pending at the bank after 24 hours is the workflow stuck case, counted stuck', async () => {
    const w = await world();
    sim.pendingPayment(legKey(w.wf, 'out'));
    await start(w);
    sim.statusOverride = () => ({ status: 'pending' });
    expect(counts(await pass(w, 6 * MIN))).toEqual({ ...empty, pending: 1 });
    expect(counts(await pass(w, 25 * HOUR))).toEqual({ ...empty, stuck: 1 });
    expect(await kinds()).toEqual([STUCK_CASE]);
  });

  it('a port refusal opens ONE case (per_diem_move_stuck), counted stuck, and a second pass opens nothing', async () => {
    const w = await world();
    sim.override = () => new MemberAccountError('PROVIDER_UNAVAILABLE', 'down');
    await expect(start(w)).rejects.toBeInstanceOf(DomainError);
    sim.override = () => new MemberAccountError('VALIDATION_FAILED', 'vendor words');
    expect(counts(await pass(w, 6 * MIN))).toEqual({ ...empty, stuck: 1 });
    expect(await cases()).toMatchObject([{ kind: STUCK_CASE, dedupe_key: stuckCaseKey(w.wf), status: 'open' }]);
    expect(counts(await pass(w, 7 * MIN))).toEqual({ ...empty, stuck: 1 });
    expect(await cases()).toHaveLength(1);
    expect(await states(w.wf)).toEqual([['out', 'submitted']]);
  });

  it('a foreign sibling under {id}:in: no port call, ONE resume-blocked case with reason foreign_in, the ledger send and out untouched, no second case', async () => {
    const w = await world();
    sim.pendingPayment(legKey(w.wf, 'out'));
    await start(w);
    const svc = new TransferService(db);
    const foreign = await svc.create({ idempotencyKey: legKey(w.wf, 'in'), kind: 'p2p', fromPartyId: uuidv7(NOW), toPartyId: uuidv7(NOW), amount: usd(500n), note: 'lunch' }, NOW);
    sim.moves = [];
    sim.statusReads = [];
    expect(counts(await pass(w, 6 * MIN))).toEqual({ ...empty, blocked: 1 });
    expect(sim.calls()).toBe(0);
    expect(await cases()).toEqual([{ kind: RESUME_BLOCKED_CASE, dedupe_key: resumeBlockedKey(w.wf, 'x'), severity: 'high', status: 'open', payload: { workflowId: w.wf, reason: 'foreign_in' } }]);
    expect((await svc.get(foreign.id))!.state).toBe('created');
    expect(await states(w.wf)).toEqual([['in', 'created'], ['out', 'submitted']]);
    expect(counts(await pass(w, 7 * MIN))).toEqual({ ...empty, blocked: 1 });
    expect(await cases()).toHaveLength(1);
    expect(sim.calls()).toBe(0);
  });

  it('a foreign sibling under {id}:undo is blocked with reason foreign_undo', async () => {
    const w = await world();
    sim.pendingPayment(legKey(w.wf, 'out'));
    await start(w);
    await new TransferService(db).create({ idempotencyKey: legKey(w.wf, 'undo'), kind: 'p2p', fromPartyId: uuidv7(NOW), toPartyId: uuidv7(NOW), amount: usd(500n), note: 'lunch' }, NOW);
    sim.reset();
    expect(counts(await pass(w, 6 * MIN))).toEqual({ ...empty, blocked: 1 });
    expect((await cases())[0]!.payload).toEqual({ workflowId: w.wf, reason: 'foreign_undo' });
    expect(sim.calls()).toBe(0);
  });

  it('a bad note and a bad key are blocked with no port call, one case each, an investigating case is left exactly as it is and a resolved one is reopened', async () => {
    const w = await world();
    const badNote = `bad-note-${uuidv7(NOW)}`;
    await rawOut(legKey(badNote, 'out'), 'pdm1:garbage');
    const badKey = `bad-key-${uuidv7(NOW)}`;
    const keyOut = await rawOut(badKey, goodNote());
    sim.reset();
    expect(counts(await pass(w, 6 * MIN))).toEqual({ ...empty, blocked: 2 });
    expect(sim.calls()).toBe(0);
    const first = await cases();
    expect(first.map((c) => [c.dedupe_key, c.kind, c.severity, c.status, c.payload])).toEqual(
      [
        [resumeBlockedKey(badNote, ''), RESUME_BLOCKED_CASE, 'high', 'open', { workflowId: badNote, reason: 'bad_note' }],
        [resumeBlockedKey(undefined, keyOut), RESUME_BLOCKED_CASE, 'high', 'open', { outId: keyOut, reason: 'bad_key' }],
      ].sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
    );
    expect(resumeBlockedKey(undefined, keyOut)).toBe(`${RESUME_CASE_PREFIX}key:${keyOut}`);

    expect(counts(await pass(w, 7 * MIN))).toEqual({ ...empty, blocked: 2 });
    expect(await cases()).toHaveLength(2);

    await db.query(`update ops.case set status = 'investigating', assigned_to = 'staff-1', assigned_at = $2 where dedupe_key = $1`, [resumeBlockedKey(badNote, ''), NOW]);
    const held = (await db.query(`select * from ops.case where dedupe_key = $1`, [resumeBlockedKey(badNote, '')])).rows[0];
    await pass(w, 8 * MIN);
    expect((await db.query(`select * from ops.case where dedupe_key = $1`, [resumeBlockedKey(badNote, '')])).rows[0]).toEqual(held);

    await db.query(`update ops.case set status = 'resolved', resolution = 'looked', resolved_at = $2 where dedupe_key = $1`, [resumeBlockedKey(undefined, keyOut), NOW]);
    await pass(w, 9 * MIN);
    const reopened = (await cases()).find((c) => c.dedupe_key === resumeBlockedKey(undefined, keyOut))!;
    expect(reopened.status).toBe('open');
    expect(reopened.payload).toMatchObject({ outId: keyOut, reason: 'bad_key', reopened: { was: 'resolved', resolution: 'looked' } });
    expect(await cases()).toHaveLength(2);
  });

  it('cannotResume: a recipient member row with no party is the workflow stuck case, counted stuck, and no resume-blocked case', async () => {
    const w = await world();
    sim.pendingPayment(legKey(w.wf, 'out'));
    await start(w);
    await db.query(`update org.member set member_party_id = null where id = $1`, [w.recipient]);
    sim.moves = [];
    expect(counts(await pass(w, 6 * MIN))).toEqual({ ...empty, stuck: 1 });
    expect(await kinds()).toEqual([STUCK_CASE]);
    expect(sim.moves).toHaveLength(0);
  });

  it('past the horizon: a move 31 days old gets one past_horizon case with no port call, and a second pass opens no second case', async () => {
    const w = await world();
    sim.pendingPayment(legKey(w.wf, 'out'));
    await start(w, at(-31 * DAY));
    sim.reset();
    const r = await pass(w, 0);
    expect(counts(r)).toEqual({ ...empty, pastHorizon: 1 });
    expect(sim.calls()).toBe(0);
    expect(await cases()).toMatchObject([{ kind: RESUME_BLOCKED_CASE, severity: 'high', status: 'open', payload: { workflowId: w.wf, reason: 'past_horizon' } }]);
    expect(counts(await pass(w, MIN))).toEqual(empty);
    expect(await cases()).toHaveLength(1);
    expect(sim.calls()).toBe(0);
    expect(await states(w.wf)).toEqual([['out', 'submitted']]);
  });

  it('rotation: with limit 2 and three blocked moves older than one good one, the good one is resumed within two passes', async () => {
    for (let i = 0; i < 3; i += 1) await rawOut(legKey(`blocked-${i}-${uuidv7(NOW)}`, 'out'), 'pdm1:garbage', at(-i * MIN - 10 * MIN));
    const w = await world();
    sim.pendingPayment(legKey(w.wf, 'out'));
    await start(w, at(-HOUR));
    // the good move is the YOUNGEST of the four
    await db.query(`update ops.transfer set created_at = $2 where idempotency_key like $1`, [`${w.wf}:%`, at(0)]);
    sim.moves = [];
    const one = await pass(w, 6 * MIN, { limit: 2 });
    expect(one.blocked).toBe(2);
    expect(one.settled).toBe(0);
    expect(one.next).toBeDefined();
    const two = await pass(w, 6 * MIN, { limit: 2, after: one.next! });
    expect(two.blocked).toBe(1);
    expect(two.settled).toBe(1);
    expect(await bal(w.recipientAccount)).toBe(2_500n);
  });

  it('a plain Error from the port on one move: the other moves are still driven, the result carries fault and next, no case is opened, the next lap retries and settles it', async () => {
    const a = await world();
    sim.pendingPayment(legKey(a.wf, 'out'));
    await start(a, at(-HOUR));
    const b = await world();
    sim.pendingPayment(legKey(b.wf, 'out'));
    await start(b, at(-30 * MIN));
    sim.reset();
    // `a` resumes by a status read: make that read fail with a plain Error, as a lost connection does.
    const realStatus = SpySim.prototype.moveStatus;
    let failA = true;
    const refA = (await db.query<{ external_id: string }>(`select r.external_id from ops.external_ref r join ops.transfer t on t.id = r.entity_id where t.idempotency_key = $1`, [legKey(a.wf, 'out')])).rows[0]!.external_id;
    sim.moveStatus = async function (this: SpySim, ref: string) {
      if (failA && ref === refA) throw new Error('connection lost');
      return realStatus.call(this, ref);
    };
    const r1 = await pass(a, 6 * HOUR, { limit: 2 });
    expect(counts(r1)).toEqual({ ...empty, settled: 1, errors: 1 });
    expect(r1.fault).toBeInstanceOf(Error);
    expect((r1.fault as Error).message).toBe('connection lost');
    expect(r1.next).toBeDefined();
    expect(await cases()).toEqual([]);
    expect(await states(a.wf)).toEqual([['out', 'submitted']]);
    expect(await states(b.wf)).toEqual([['in', 'settled'], ['out', 'settled']]);
    // it throws on every pass and still stops nobody: a move ordered after it is driven on every lap
    const c = await world();
    sim.pendingPayment(legKey(c.wf, 'out'));
    await start(c, at(-20 * MIN));
    const r2 = await pass(a, 7 * HOUR, { limit: 2 });
    expect(counts(r2)).toEqual({ ...empty, settled: 1, errors: 1 });
    expect(await states(c.wf)).toEqual([['in', 'settled'], ['out', 'settled']]);
    expect(await states(a.wf)).toEqual([['out', 'submitted']]);
    const d = await world();
    sim.pendingPayment(legKey(d.wf, 'out'));
    await start(d, at(-10 * MIN));
    const r3 = await pass(a, 8 * HOUR, { limit: 2 });
    expect(counts(r3)).toEqual({ ...empty, settled: 1, errors: 1 });
    expect(await states(d.wf)).toEqual([['in', 'settled'], ['out', 'settled']]);
    failA = false;
    expect(counts(await pass(a, 9 * HOUR, { limit: 2 }))).toEqual({ ...empty, settled: 1 });
    expect(await states(a.wf)).toEqual([['in', 'settled'], ['out', 'settled']]);
    expect(await cases()).toEqual([]);
  });

  it('an outcome stuck with no open stuck case (a person already resolved the workflow case) is counted blocked, not stuck', async () => {
    const w = await world();
    sim.pendingPayment(legKey(w.wf, 'out'));
    await start(w);
    // the workflow's own case exists but is resolved, and `openCase` never reopens it
    await db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at, resolution, resolved_at) values ($1, $2, $3, 'high', 'resolved', '{}', $4, 'x', $4)`, [uuidv7(NOW), STUCK_CASE, stuckCaseKey(w.wf), NOW]);
    sim.before = (key) => {
      if (key === legKey(w.wf, 'in')) sim.setStatus(w.recipientAccount, 'frozen');
      if (key === legKey(w.wf, 'undo')) sim.setStatus(w.senderAccount, 'closed');
    };
    expect(counts(await pass(w, 6 * MIN))).toEqual({ ...empty, blocked: 1 });
    expect((await states(w.wf)).at(-1)).toEqual(['undo', 'pending_hold']);
    expect((await cases()).map((c) => [c.kind, c.status])).toEqual([[RESUME_BLOCKED_CASE, 'open'], [STUCK_CASE, 'resolved']].sort());
  });

  it('THE RACE: the pass and a concurrent runPerDiemMove on one move, the first move call held: one bank move per leg key and one transfer per leg', async () => {
    const w = await world();
    sim.override = () => new MemberAccountError('PROVIDER_UNAVAILABLE', 'down');
    await expect(start(w)).rejects.toBeInstanceOf(DomainError);
    sim.reset();
    let release!: () => void;
    const open = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const hasEntered = new Promise<void>((r) => (entered = r));
    let first = true;
    sim.gate = async () => {
      if (!first) return;
      first = false;
      entered();
      await open;
    };
    const resumed = pass(w, 6 * MIN);
    await hasEntered;
    const caller = runPerDiemMove(w.deps, w.input, at(6 * MIN));
    await new Promise((r) => setTimeout(r, 20));
    release();
    const [a, b] = await Promise.all([resumed, caller]);
    expect(counts(a)).toEqual({ ...empty, settled: 1 });
    expect(b.status).toBe('settled');
    const perKey = new Map<string, number>();
    for (const m of sim.moves) perKey.set(m.key, (perKey.get(m.key) ?? 0) + 1);
    expect([...perKey.entries()].sort()).toEqual([[legKey(w.wf, 'in'), 1], [legKey(w.wf, 'out'), 1]]);
    expect(await transferCount()).toBe(2);
    expect(await bal(w.recipientAccount)).toBe(2_500n);
    expect(await bal(w.senderAccount)).toBe(7_500n);
  });

  /** The workflow holds the undo leg (recipient frozen, sender closed); the stuck case is then deleted, as a crash between the two writes leaves it. */
  async function heldUndoNoCase(): Promise<World> {
    const w = await world();
    sim.before = (key) => {
      if (key === legKey(w.wf, 'in')) sim.setStatus(w.recipientAccount, 'frozen');
      if (key === legKey(w.wf, 'undo')) sim.setStatus(w.senderAccount, 'closed');
    };
    expect((await start(w)).status).toBe('stuck');
    return w;
  }
  const outIdOf = async (wf: string) => (await db.query<{ id: string }>(`select id from ops.transfer where idempotency_key = $1`, [legKey(wf, 'out')])).rows[0]!.id;
  const holds = async () => (await db.query(`select 1 from ops.transfer where hold_releases_at is not null`)).rows.length;

  it('THE ACCEPTANCE CASE (T-1325): a held undo with no case gets ONE resume-blocked case, held_undo, with no port call and no state change; a second pass opens nothing', async () => {
    const w = await heldUndoNoCase();
    await db.query(`delete from ops.case`);
    expect(await states(w.wf)).toEqual([['in', 'failed'], ['out', 'settled'], ['undo', 'pending_hold']]);
    const holdsBefore = await holds();
    const journalsBefore = await journals();
    sim.reset();
    const r = await pass(w, 6 * MIN);
    expect(counts(r)).toEqual({ ...empty, held: 1 });
    expect(await cases()).toEqual([{ kind: RESUME_BLOCKED_CASE, dedupe_key: resumeBlockedKey(w.wf, await outIdOf(w.wf)), severity: 'high', status: 'open', payload: { workflowId: w.wf, reason: 'held_undo' } }]);
    expect(sim.calls()).toBe(0);
    expect(await states(w.wf)).toEqual([['in', 'failed'], ['out', 'settled'], ['undo', 'pending_hold']]);
    expect(await holds()).toBe(holdsBefore);
    expect(await journals()).toBe(journalsBefore);
    expect(counts(await pass(w, 7 * MIN))).toEqual(empty);
    expect(await cases()).toHaveLength(1);
    expect(sim.calls()).toBe(0);
  });

  it('a held in with no case is surfaced with reason held_in, and the leg is left as it is', async () => {
    const w = await world();
    sim.pendingPayment(legKey(w.wf, 'out'));
    await start(w);
    // the out leg settles and a person holds the in leg through TransferService before the workflow saw it
    const svc = new TransferService(db);
    const out = (await db.query<{ id: string; note: string }>(`select id, note from ops.transfer where idempotency_key = $1`, [legKey(w.wf, 'out')])).rows[0]!;
    await svc.apply(out.id, 'settle', NOW);
    const inLeg = await svc.create({ idempotencyKey: legKey(w.wf, 'in'), kind: 'p2p', toPartyId: uuidv7(NOW), amount: usd(2_500n), note: out.note }, NOW);
    await svc.apply(inLeg.id, 'submit', NOW);
    await svc.apply(inLeg.id, 'hold', NOW, { holdReleasesAt: at(HOUR) });
    sim.reset();
    expect(counts(await pass(w, 6 * MIN))).toEqual({ ...empty, held: 1 });
    expect((await cases()).map((c) => [c.kind, c.severity, c.payload])).toEqual([[RESUME_BLOCKED_CASE, 'high', { workflowId: w.wf, reason: 'held_in' }]]);
    expect(await states(w.wf)).toEqual([['in', 'pending_hold'], ['out', 'settled']]);
    expect(sim.calls()).toBe(0);
    expect(counts(await pass(w, 7 * MIN))).toEqual(empty);
    expect(await cases()).toHaveLength(1);
    expect(sim.calls()).toBe(0);
  });

  it('the stuck case is never touched: resolved, a pass opens the resume case and leaves the stuck row byte-equal; investigating, a pass opens nothing', async () => {
    const w = await heldUndoNoCase();
    await db.query(`update ops.case set status = 'resolved', resolution = 'looked', resolved_at = $2 where dedupe_key = $1`, [stuckCaseKey(w.wf), NOW]);
    const stuckRow = async () => (await db.query(`select * from ops.case where dedupe_key = $1`, [stuckCaseKey(w.wf)])).rows[0];
    const before = await stuckRow();
    expect(before?.payload).toHaveProperty('why');
    expect(counts(await pass(w, 6 * MIN))).toEqual({ ...empty, held: 1 });
    expect(await stuckRow()).toEqual(before);
    expect((await cases()).map((c) => [c.kind, c.status])).toEqual([[RESUME_BLOCKED_CASE, 'open'], [STUCK_CASE, 'resolved']].sort());

    const x = await heldUndoNoCase();
    await db.query(`update ops.case set status = 'investigating' where dedupe_key = $1`, [stuckCaseKey(x.wf)]);
    const open = (await cases()).length;
    expect(counts(await pass(x, 6 * MIN))).toEqual({ ...empty, held: 0 });
    expect(await cases()).toHaveLength(open);
  });

  it('a resolved resume-blocked case is reopened and counted; one still open counts 0', async () => {
    const w = await heldUndoNoCase();
    await db.query(`update ops.case set status = 'resolved', resolution = 'seen', resolved_at = $2 where dedupe_key = $1`, [stuckCaseKey(w.wf), NOW]);
    expect(counts(await pass(w, 6 * MIN))).toEqual({ ...empty, held: 1 });
    await db.query(`update ops.case set status = 'resolved', resolution = 'seen again', resolved_at = $2 where kind = $1`, [RESUME_BLOCKED_CASE, NOW]);
    expect(counts(await pass(w, 7 * MIN))).toEqual({ ...empty, held: 1 });
    const c = (await cases()).find((x) => x.kind === RESUME_BLOCKED_CASE)!;
    expect(c.status).toBe('open');
    expect(c.payload).toMatchObject({ workflowId: w.wf, reason: 'held_undo', reopened: { was: 'resolved', resolution: 'seen again' } });
    expect(counts(await pass(w, 8 * MIN))).toEqual({ ...empty, held: 0 });
  });

  it('past the horizon: a held undo 33 days old is surfaced once; one 38 days old is not', async () => {
    const w = await heldUndoNoCase();
    await db.query(`delete from ops.case`);
    await db.query(`update ops.transfer set created_at = $2 where idempotency_key like $1`, [`${w.wf}:%`, at(-33 * DAY)]);
    expect(counts(await pass(w, 0))).toEqual({ ...empty, held: 1 });
    expect(counts(await pass(w, MIN))).toEqual(empty);
    const x = await heldUndoNoCase();
    await db.query(`delete from ops.case where dedupe_key = $1`, [stuckCaseKey(x.wf)]);
    await db.query(`update ops.transfer set created_at = $2 where idempotency_key like $1`, [`${x.wf}:%`, at(-38 * DAY)]);
    expect(counts(await pass(x, 0))).toEqual(empty);
  });

  it('held counts only a written row: a case opened by a concurrent pass between the read and the insert is left as it is and counts 0', async () => {
    const w = await heldUndoNoCase();
    await db.query(`delete from ops.case`);
    const outId = await outIdOf(w.wf);
    const realQuery = db.query.bind(db);
    const racing = Object.create(db) as TestDatabase;
    let raced = false;
    racing.query = (async (sql: string, params?: unknown[]) => {
      const res = await realQuery(sql, params);
      if (!raced && /pending_hold/.test(sql) && /not exists/.test(sql) && res.rows.length > 0) {
        raced = true;
        await realQuery(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, $2, $3, 'high', 'open', $4, $5)`, [uuidv7(NOW), RESUME_BLOCKED_CASE, resumeBlockedKey(w.wf, outId), { workflowId: w.wf, reason: 'other_pass' }, NOW]);
      }
      return res;
    }) as TestDatabase['query'];
    const r = await resumePerDiemMoves({ ...w.deps, db: racing }, at(6 * MIN));
    expect(raced).toBe(true);
    expect(counts(r)).toEqual(empty);
    expect((await cases()).map((c) => [c.status, c.payload])).toEqual([['open', { workflowId: w.wf, reason: 'other_pass' }]]);
  });

  it('a throw from the case insert for one held move: the other still gets its case in the same pass, errors 1, fault set, next kept from a full page', async () => {
    const a = await heldUndoNoCase();
    const b = await heldUndoNoCase();
    await db.query(`delete from ops.case`);
    // two unfinished moves fill the page (limit 2), so the result carries a cursor
    for (let i = 0; i < 2; i += 1) {
      const c = await world();
      sim.pendingPayment(legKey(c.wf, 'out'));
      await start(c);
    }
    sim.reset();
    const realQuery = db.query.bind(db);
    const flaky = Object.create(db) as TestDatabase;
    // a and b tie on created_at, so either may come first: fail whichever held insert runs FIRST, so a loop that stopped after a throw would leave the other without its case
    const heldKeys = [resumeBlockedKey(a.wf, ''), resumeBlockedKey(b.wf, '')];
    let failed: unknown;
    flaky.query = ((sql: string, params?: unknown[]) => {
      if (failed === undefined && /insert into ops\.case/.test(sql) && heldKeys.includes(params?.[2] as string)) {
        failed = params?.[2];
        return Promise.reject(new Error('db down'));
      }
      return realQuery(sql, params);
    }) as TestDatabase['query'];
    const r = await resumePerDiemMoves({ ...a.deps, db: flaky }, at(6 * MIN), { limit: 2 });
    expect(counts(r)).toEqual({ ...empty, settled: 2, held: 1, errors: 1 });
    expect(r.fault).toBeInstanceOf(Error);
    expect((r.fault as Error).message).toBe('db down');
    expect(r.next).toBeDefined();
    expect(failed).toBeDefined();
    const other = heldKeys.find((k) => k !== failed);
    expect((await cases()).map((c) => [c.dedupe_key, c.status])).toEqual([[other, 'open']]);
  });

  it('writes no hold release time and no leg state of its own', async () => {
    const w = await world();
    sim.pendingPayment(legKey(w.wf, 'out'));
    await start(w);
    await pass(w, 6 * MIN);
    expect((await db.query(`select 1 from ops.transfer where hold_releases_at is not null`)).rows).toHaveLength(0);
  });

  // T-1339: a read after the page that fails is counted, never thrown, so the caller still keeps `next`.
  /** Rejects `db.query` with `err` for exactly the given statements and passes everything else to the real client. */
  const failReads = (sqls: string[], err: Error) => {
    const real = db.query.bind(db);
    return vi.spyOn(db, 'query').mockImplementation(((sql: string, params?: unknown[]) => (sqls.includes(sql) ? Promise.reject(err) : real(sql, params))) as typeof db.query);
  };
  const blockedOut = async (ageMs: number): Promise<string> => {
    const id = `blocked-${uuidv7(NOW)}`;
    await rawOut(legKey(id, 'out'), 'pdm1:garbage', at(ageMs));
    return id;
  };

  describe('a failing read after the page (T-1339)', () => {
    afterEach(() => vi.restoreAllMocks());

    it('the past-horizon read fails on every pass: each pass still drives its page, counts the error, raises the injected error and returns next, so page 2 is reached', async () => {
      const w = await world();
      const older = await blockedOut(-20 * MIN);
      const newer = await blockedOut(-10 * MIN);
      const boom = new Error('past horizon read failed');
      failReads([MOVE_PAST_HORIZON_SQL], boom);
      const r1 = await pass(w, 0, { limit: 1 });
      expect(counts(r1)).toEqual({ ...empty, blocked: 1, errors: 1 });
      expect(r1.fault).toBe(boom);
      expect(r1.next).toBeDefined();
      expect((await cases()).map((c) => c.dedupe_key)).toEqual([resumeBlockedKey(older, '')]);
      const r2 = await pass(w, 0, { limit: 1, after: r1.next! });
      expect(counts(r2)).toEqual({ ...empty, blocked: 1, errors: 1 });
      expect(r2.fault).toBe(boom);
      expect((await cases()).map((c) => c.dedupe_key).sort()).toEqual([resumeBlockedKey(older, ''), resumeBlockedKey(newer, '')].sort());
    });

    it('with the past-horizon read failing, a held undo with no case still gets its case and held 1', async () => {
      const w = await heldUndoNoCase();
      await db.query(`delete from ops.case`);
      const boom = new Error('past horizon read failed');
      failReads([MOVE_PAST_HORIZON_SQL], boom);
      const r = await pass(w, 6 * MIN);
      expect(counts(r)).toEqual({ ...empty, held: 1, errors: 1 });
      expect(r.fault).toBe(boom);
      expect(await cases()).toMatchObject([{ kind: RESUME_BLOCKED_CASE, dedupe_key: resumeBlockedKey(w.wf, await outIdOf(w.wf)), payload: { workflowId: w.wf, reason: 'held_undo' } }]);
    });

    it('the held read fails and the past-horizon read works: the move past the horizon is still surfaced, errors 1, fault is the injected error, next is set', async () => {
      const w = await world();
      sim.pendingPayment(legKey(w.wf, 'out'));
      await start(w, at(-31 * DAY));
      await blockedOut(-10 * MIN);
      sim.reset();
      const boom = new Error('held read failed');
      failReads([HELD_WITHOUT_CASE_SQL], boom);
      const r = await pass(w, 0, { limit: 1 });
      expect(counts(r)).toEqual({ ...empty, blocked: 1, pastHorizon: 1, errors: 1 });
      expect(r.fault).toBe(boom);
      expect(r.next).toBeDefined();
    });

    it('both reads fail: errors 2 and fault is the past-horizon error; a page move that also throws a plain Error comes first', async () => {
      const w = await world();
      await blockedOut(-10 * MIN);
      const pastErr = new Error('past horizon read failed');
      const heldErr = new Error('held read failed');
      const real = db.query.bind(db);
      vi.spyOn(db, 'query').mockImplementation(((sql: string, params?: unknown[]) => (sql === MOVE_PAST_HORIZON_SQL ? Promise.reject(pastErr) : sql === HELD_WITHOUT_CASE_SQL ? Promise.reject(heldErr) : real(sql, params))) as typeof db.query);
      const r = await pass(w, 0, { limit: 1 });
      expect(counts(r)).toEqual({ ...empty, blocked: 1, errors: 2 });
      expect(r.fault).toBe(pastErr);
      expect(r.next).toBeDefined();
      vi.restoreAllMocks();

      // a page move whose drive throws a plain Error: errors 3, and the page error is the fault
      const a = await world();
      sim.pendingPayment(legKey(a.wf, 'out'));
      await start(a, at(-HOUR));
      sim.reset();
      const pageErr = new Error('connection lost');
      sim.moveStatus = async () => {
        throw pageErr;
      };
      failReads([MOVE_PAST_HORIZON_SQL, HELD_WITHOUT_CASE_SQL], new Error('read failed'));
      const r2 = await pass(a, 6 * HOUR, { limit: 50 });
      expect(r2.errors).toBe(3);
      expect(r2.fault).toBe(pageErr);
    });

    it('a failing selection still rejects the pass: there is no page and no cursor to keep', async () => {
      const w = await world();
      const boom = new Error('selection failed');
      failReads([MOVE_RESUME_SQL], boom);
      await expect(pass(w, 0)).rejects.toBe(boom);
    });
  });
});

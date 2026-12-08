// TST-INS-029 (REQ-INS-029, T-1285, ADR-019 decision 2 and R3): `creditPerDiem` is ONE bank-first book payment from the institution's home
// account to a student's per-diem (transfer kind `allowance`), with no Zuz journal and no Zuz credit. Over the MemberAccountSimulator and PGlite;
// the port is spied on to count calls. A bank rejection is final under its key. Money asserts compare bigint.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DomainError, money, uuidv7 } from '@zuz/domain';
import { MemberAccountError, MemberAccountSimulator, type MoveInput, type MoveResult, type MoveStatusView } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { ApprovalService } from '../approvals/service.ts';
import { AuditService } from '../audit/service.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { KybGate } from '../institutions/kyb-gate.ts';
import { InstitutionKyb } from '../institutions/kyb.ts';
import { InstitutionUsBanking } from '../institutions/us-banking.ts';
import { linkRef } from '../ops/external-ref.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { decideKyb } from '../test-institution.ts';
import { TransferService } from '../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { creditNote, creditPerDiem, RAIL_CASE, railCaseKey, STUCK_CASE, stuckCaseKey, type PerDiemCreditDeps } from './per-diem-credit.ts';
import { perDiemHome } from './per-diem-home.ts';
import { legMemo } from './per-diem-leg.ts';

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
  statusOverride: (() => MoveStatusView) | undefined;
  override async move(input: MoveInput, key: string): Promise<MoveResult> {
    this.moves.push({ input, key });
    const o = this.override?.(key);
    if (o instanceof Error) throw o;
    if (o) return o;
    return super.move(input, key);
  }
  override async moveStatus(ref: string) {
    this.statusReads.push(ref);
    return this.statusOverride?.() ?? super.moveStatus(ref);
  }
  reset() {
    this.moves = [];
    this.statusReads = [];
    this.override = undefined;
    this.statusOverride = undefined;
  }
}
const sim = new SpySim();
let n = 0;

interface World {
  key: string;
  enrolment: string;
  party: string;
  inst: string;
  account: string;
  home: string;
  deps: PerDiemCreditDeps;
  input: { key: string; enrolmentId: string; amount: ReturnType<typeof usd> };
}

/** A fresh institution with its own home (holding `funds`) and one student with a per-diem account. */
async function world(o: { flags?: Record<string, boolean>; port?: PerDiemCreditDeps['port']; home?: string | undefined; funds?: bigint; stuckAfterMs?: number; noAccount?: boolean } = {}): Promise<World> {
  sim.reset();
  const k = ++n;
  const home = `h:credchap${k}`;
  const inst = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [inst]);
  const enrolment = uuidv7(NOW);
  const party = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, inst, party]);
  const opened = await sim.openAccount({ subjectId: enrolment, homeRef: home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415558${String(1000 + k)}` } }, `open-${enrolment}`);
  if (!('accountRef' in opened)) throw new Error('no account');
  if (!o.noAccount) await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: PROVIDER, externalId: opened.accountRef });
  if ((o.funds ?? 10_000n) > 0n) sim.fundHome(home, usd(o.funds ?? 10_000n));
  sim.reset();
  const key = `allowance:sched${k}:2026-12-08:${party}`;
  const deps: PerDiemCreditDeps = {
    db,
    flags: new StaticFlags(undefined, { 'wallet.perDiem': true, ...(o.flags ?? {}) }),
    transfers: new TransferService(db),
    port: 'port' in o ? o.port : sim,
    provider: PROVIDER,
    homeOf: async () => ('home' in o ? o.home : home),
    ...(o.stuckAfterMs !== undefined ? { stuckAfterMs: o.stuckAfterMs } : {}),
  };
  return { key, enrolment, party, inst, account: opened.accountRef, home, deps, input: { key, enrolmentId: enrolment, amount: usd(2_500n) } };
}

const bal = async (acct: string) => (await sim.account(acct)).balance.minor;
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof DomainError) return e;
    throw e;
  }
  throw new Error('expected a DomainError');
};
const credit = (w: World, now = NOW) => creditPerDiem(w.deps, w.input, now);
const rowsOf = async (key: string) =>
  (await db.query<{ id: string; kind: string; state: string; from_party_id: string | null; to_party_id: string | null; amount_minor: string; journal_id: string | null; failure_code: string | null; note: string | null }>(
    `select id, kind, state, from_party_id, to_party_id, amount_minor, journal_id, failure_code, note from ops.transfer where idempotency_key = $1`,
    [key],
  )).rows;
const casesOf = async (dedupe: string) => (await db.query<{ kind: string; severity: string; dedupe_key: string; status: string; payload: Record<string, unknown> }>(`select kind, severity, dedupe_key, status, payload from ops.case where dedupe_key = $1`, [dedupe])).rows;
const journals = async () => (await db.query<{ c: string }>('select count(*)::text as c from ledger.journal')).rows[0]!.c;
const NOTE_SHAPE = /^pda1:[^:]+:h=([0-9a-f]{16})$/;
/** A transfer the ledger allowance path would have made under the key (no `pda1:` note). */
async function ledgerMade(w: World, upTo: 'created' | 'submitted' | 'settled' | 'failed'): Promise<string> {
  const t = await w.deps.transfers.create({ idempotencyKey: w.key, kind: 'allowance', toPartyId: w.party, amount: w.input.amount, note: 'allowance run' }, NOW);
  if (upTo !== 'created') await w.deps.transfers.apply(t.id, 'submit', NOW);
  if (upTo === 'settled') await w.deps.transfers.apply(t.id, 'settle', NOW);
  if (upTo === 'failed') await w.deps.transfers.apply(t.id, 'fail', NOW, { failureCode: 'X' });
  return t.id;
}

describe('creditPerDiem (T-1285)', () => {
  it('happy path: ONE port move home to the student for the amount, ONE settled allowance transfer, no journal', async () => {
    const w = await world();
    const before = await journals();
    const r = await credit(w);
    expect(r.status).toBe('settled');
    expect(sim.moves).toHaveLength(1);
    expect(sim.moves[0]!.key).toBe(w.key);
    expect(sim.moves[0]!.input).toMatchObject({ fromRef: w.home, toRef: w.account, amount: usd(2_500n), memo: legMemo(w.key) });
    expect(await bal(w.account)).toBe(2_500n);
    expect(sim.homeBalance(w.home).minor).toBe(7_500n);
    const t = await rowsOf(w.key);
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ kind: 'allowance', state: 'settled', from_party_id: null, to_party_id: w.party, journal_id: null, id: r.transferId });
    expect(BigInt(t[0]!.amount_minor)).toBe(2_500n);
    expect(t[0]!.note).toBe(creditNote(w.enrolment, w.home));
    expect(t[0]!.note).toMatch(NOTE_SHAPE);
    expect(t[0]!.note).not.toContain(w.home);
    expect(await journals()).toBe(before);
  });

  it('a replay after settled makes no port call and answers the same', async () => {
    const w = await world();
    const a = await credit(w);
    sim.reset();
    expect(await credit(w)).toEqual(a);
    expect(sim.moves).toHaveLength(0);
    expect(sim.statusReads).toHaveLength(0);
    expect(await rowsOf(w.key)).toHaveLength(1);
  });

  it('is FEATURE_OFF with wallet.perDiem off or a binding that is not a MemberAccountPort: no call, no row', async () => {
    for (const o of [{ flags: { 'wallet.perDiem': false } }, { port: undefined }, { port: {} as never }]) {
      const w = await world(o);
      expect((await code(credit(w))).code).toBe('FEATURE_OFF');
      expect(sim.moves).toHaveLength(0);
      expect(await rowsOf(w.key)).toHaveLength(0);
    }
  });

  it('a student with no per-diem account is FEATURE_OFF with reason no_per_diem_account: no call, no row; no home is FEATURE_OFF too', async () => {
    const w = await world({ noAccount: true });
    const e = await code(credit(w));
    expect(e.code).toBe('FEATURE_OFF');
    expect(e.extra).toMatchObject({ reason: 'no_per_diem_account' });
    expect(sim.moves).toHaveLength(0);
    expect(await rowsOf(w.key)).toHaveLength(0);
    const none = await world({ home: undefined });
    const e2 = await code(credit(none));
    expect(e2.code).toBe('FEATURE_OFF');
    expect(e2.extra).not.toMatchObject({ reason: 'no_per_diem_account' });
    expect(sim.moves).toHaveLength(0);
    expect(await rowsOf(none.key)).toHaveLength(0);
  });

  it('refuses the shape before any row: key, amount, an unknown or unverified enrolment, one with no party', async () => {
    const w = await world();
    const bad = async (input: Partial<World['input']>, c: string) => {
      expect((await code(creditPerDiem(w.deps, { ...w.input, ...input }, NOW))).code).toBe(c);
      expect(sim.moves).toHaveLength(0);
    };
    await bad({ key: 'short' }, 'VALIDATION_FAILED');
    await bad({ key: 'x'.repeat(129) }, 'VALIDATION_FAILED');
    await bad({ key: 'Noa Example allowance' }, 'VALIDATION_FAILED');
    await bad({ amount: usd(0n) }, 'VALIDATION_FAILED');
    await bad({ amount: usd(-5n) }, 'VALIDATION_FAILED');
    await bad({ amount: { minor: 5n, currency: 'ILS' } }, 'VALIDATION_FAILED');
    await bad({ amount: { minor: 5 as unknown as bigint, currency: 'USD' } }, 'VALIDATION_FAILED');
    await bad({ amount: usd(BigInt(Number.MAX_SAFE_INTEGER) + 1n) }, 'VALIDATION_FAILED');
    await bad({ enrolmentId: uuidv7(NOW) }, 'NOT_FOUND');
    const invited = uuidv7(NOW);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Invited', $3, 'invited')`, [invited, w.inst, uuidv7(NOW)]);
    await bad({ enrolmentId: invited }, 'NOT_FOUND');
    const noParty = uuidv7(NOW);
    await db.query(`insert into org.member (id, institution_id, member_name, status) values ($1, $2, 'No party', 'active')`, [noParty, w.inst]);
    await bad({ enrolmentId: noParty }, 'NOT_FOUND');
    expect(await rowsOf(w.key)).toHaveLength(0);
    // a long key (the memo then holds a digest of its head) and every allowed character are accepted
    const ok = await creditPerDiem(w.deps, { ...w.input, key: `A.b_c:${'9'.repeat(100)}:d-1` }, NOW);
    expect(ok.status).toBe('settled');
  });

  it('pending, then sent: the second call uses moveStatus and settles with no second movement', async () => {
    const w = await world();
    sim.pendingPayment(w.key);
    const a = await credit(w);
    expect(a.status).toBe('pending');
    expect((await rowsOf(w.key))[0]!.state).toBe('submitted');
    const b = await credit(w);
    expect(b).toMatchObject({ status: 'settled', transferId: a.transferId });
    expect(sim.moves).toHaveLength(1);
    expect(sim.statusReads).toHaveLength(1);
    expect(await bal(w.account)).toBe(2_500n);
    expect((await rowsOf(w.key))[0]!.state).toBe('settled');
  });

  it('INSUFFICIENT_FUNDS: rejected, the transfer failed, a replay makes no call; funding the home later and calling again with the same key still makes NO call and stays rejected (final under its key)', async () => {
    const w = await world({ funds: 100n });
    const a = await credit(w);
    expect(a).toMatchObject({ status: 'rejected', reason: 'INSUFFICIENT_FUNDS' });
    expect(sim.moves).toHaveLength(1);
    expect(await rowsOf(w.key)).toMatchObject([{ state: 'failed', failure_code: 'INSUFFICIENT_FUNDS' }]);
    expect(await credit(w)).toEqual(a);
    expect(sim.moves).toHaveLength(1);
    sim.fundHome(w.home, usd(50_000n));
    expect(await credit(w)).toEqual(a);
    expect(sim.moves).toHaveLength(1);
    expect(await bal(w.account)).toBe(0n);
    expect(await rowsOf(w.key)).toMatchObject([{ state: 'failed' }]);
    // a new key (a new payment) is paid
    const fresh = await creditPerDiem(w.deps, { ...w.input, key: `${w.key}:again` }, NOW);
    expect(fresh.status).toBe('settled');
    expect(await bal(w.account)).toBe(2_500n);
  });

  it('a student account confirmed frozen or closed by `account` is ACCOUNT_FROZEN or ACCOUNT_CLOSED; unconfirmed is REJECTED_UNVERIFIED', async () => {
    for (const [status, reason] of [['frozen', 'ACCOUNT_FROZEN'], ['closed', 'ACCOUNT_CLOSED']] as const) {
      const w = await world();
      sim.setStatus(w.account, status);
      const r = await credit(w);
      expect(r).toMatchObject({ status: 'rejected', reason });
      expect(await rowsOf(w.key)).toMatchObject([{ state: 'failed', failure_code: reason }]);
      const calls = sim.moves.length;
      expect(await credit(w)).toEqual(r);
      expect(sim.moves).toHaveLength(calls);
    }
    const w = await world();
    sim.override = () => ({ status: 'rejected', reason: 'ACCOUNT_FROZEN' });
    const r = await credit(w);
    expect(r).toMatchObject({ status: 'rejected', reason: 'REJECTED_UNVERIFIED' });
    expect(await rowsOf(w.key)).toMatchObject([{ state: 'failed', failure_code: 'REJECTED_UNVERIFIED' }]);
  });

  describe('the rail guard', () => {
    it('a settled ledger-rail allowance of the same amount to the same member party answers settled: no port call, no case', async () => {
      const w = await world();
      const id = await ledgerMade(w, 'settled');
      expect(await credit(w)).toEqual({ status: 'settled', transferId: id });
      expect(sim.moves).toHaveLength(0);
      expect(await casesOf(railCaseKey(w.key))).toHaveLength(0);
    });

    it('a settled transfer of another kind (a pdm1: p2p move) under the key is a plain IDEMPOTENCY_CONFLICT, never settled, no case, no call', async () => {
      const w = await world();
      const t = await w.deps.transfers.create({ idempotencyKey: w.key, kind: 'p2p', toPartyId: w.party, amount: w.input.amount, note: `pdm1:${w.enrolment}:${w.enrolment}:h=0123456789abcdef` }, NOW);
      await w.deps.transfers.apply(t.id, 'submit', NOW);
      await w.deps.transfers.apply(t.id, 'settle', NOW);
      const e = await code(credit(w));
      expect(e.code).toBe('IDEMPOTENCY_CONFLICT');
      expect(e.extra).not.toMatchObject({ reason: 'rail_conflict' });
      expect(sim.moves).toHaveLength(0);
      expect(await casesOf(railCaseKey(w.key))).toHaveLength(0);
    });

    it('a ledger allowance of another amount or currency, settled or not, is a plain IDEMPOTENCY_CONFLICT with no case', async () => {
      for (const upTo of ['settled', 'submitted'] as const) {
        const w = await world();
        const t = await w.deps.transfers.create({ idempotencyKey: w.key, kind: 'allowance', toPartyId: uuidv7(NOW), amount: usd(1n), note: 'x' }, NOW);
        await w.deps.transfers.apply(t.id, 'submit', NOW);
        if (upTo === 'settled') await w.deps.transfers.apply(t.id, 'settle', NOW);
        const e = await code(credit(w));
        expect(e.code).toBe('IDEMPOTENCY_CONFLICT');
        expect(e.extra).not.toMatchObject({ reason: 'rail_conflict' });
        expect(sim.moves).toHaveLength(0);
        expect(await casesOf(railCaseKey(w.key))).toHaveLength(0);
      }
    });

    it('a settled ledger allowance with a different party but the same amount is a plain IDEMPOTENCY_CONFLICT: not this member, no case', async () => {
      const w = await world();
      const t = await w.deps.transfers.create({ idempotencyKey: w.key, kind: 'allowance', toPartyId: uuidv7(NOW), amount: w.input.amount, note: 'x' }, NOW);
      await w.deps.transfers.apply(t.id, 'submit', NOW);
      await w.deps.transfers.apply(t.id, 'settle', NOW);
      const e = await code(credit(w));
      expect(e.code).toBe('IDEMPOTENCY_CONFLICT');
      expect(e.extra).not.toMatchObject({ reason: 'rail_conflict' });
      expect(sim.moves).toHaveLength(0);
      expect(await casesOf(railCaseKey(w.key))).toHaveLength(0);
    });

    it('the rail guard answers rail_conflict with wallet.perDiem OFF, with no port call', async () => {
      const w = await world({ flags: { 'wallet.perDiem': false } });
      await ledgerMade(w, 'submitted');
      const e = await code(credit(w));
      expect(e.code).toBe('IDEMPOTENCY_CONFLICT');
      expect(e.extra).toMatchObject({ reason: 'rail_conflict' });
      expect(sim.moves).toHaveLength(0);
      expect(await casesOf(railCaseKey(w.key))).toHaveLength(1);
    });

    it('a created, submitted or failed ledger-rail transfer is IDEMPOTENCY_CONFLICT with reason rail_conflict and ONE allowance_rail_conflict case, never sent to the bank', async () => {
      for (const upTo of ['created', 'submitted', 'failed'] as const) {
        const w = await world();
        const id = await ledgerMade(w, upTo);
        for (let i = 0; i < 2; i++) {
          const e = await code(credit(w));
          expect(e.code).toBe('IDEMPOTENCY_CONFLICT');
          expect(e.extra).toMatchObject({ reason: 'rail_conflict' });
        }
        expect(sim.moves).toHaveLength(0);
        expect(sim.statusReads).toHaveLength(0);
        const cs = await casesOf(railCaseKey(w.key));
        expect(cs).toHaveLength(1);
        expect(cs[0]).toMatchObject({ kind: RAIL_CASE, severity: 'high', dedupe_key: `allowance-rail:${w.key}`, status: 'open' });
        expect(cs[0]!.payload).toEqual({ transferId: id, amount: { minor: '2500', currency: 'USD' } });
        expect((await rowsOf(w.key))[0]!.state).toBe(upTo);
      }
    });

    it('a plain key conflict (another enrolment, amount or party under a per-diem credit) is IDEMPOTENCY_CONFLICT without a rail_conflict reason', async () => {
      const w = await world();
      await credit(w);
      sim.reset();
      const other = uuidv7(NOW);
      await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Other', $3, 'active')`, [other, w.inst, uuidv7(NOW)]);
      for (const input of [{ ...w.input, enrolmentId: other }, { ...w.input, amount: usd(2_600n) }]) {
        const e = await code(creditPerDiem(w.deps, input, NOW));
        expect(e.code).toBe('IDEMPOTENCY_CONFLICT');
        expect(e.extra).not.toMatchObject({ reason: 'rail_conflict' });
      }
      expect(sim.moves).toHaveLength(0);
      expect(await casesOf(railCaseKey(w.key))).toHaveLength(0);
      expect(await bal(w.account)).toBe(2_500n);
    });
  });

  describe('resume first', () => {
    it('a submitted credit is finished without the flag, the binding check on the enrolment status or the account guard', async () => {
      const w = await world();
      sim.pendingPayment(w.key);
      await credit(w);
      await db.query(`update org.member set status = 'removed' where id = $1`, [w.enrolment]);
      w.deps.flags = new StaticFlags(undefined, { 'wallet.perDiem': false });
      const b = await credit(w);
      expect(b.status).toBe('settled');
      expect(sim.moves).toHaveLength(1);
    });

    it('a settled or failed credit whose member row is gone is answered from its row, not stuck, with no case', async () => {
      for (const funds of [10_000n, 100n]) {
        const w = await world({ funds });
        const a = await credit(w);
        sim.reset();
        await db.query('delete from org.member where id = $1', [w.enrolment]);
        expect(await credit(w)).toEqual(a);
        expect(sim.moves).toHaveLength(0);
        expect(await casesOf(stuckCaseKey(w.key))).toHaveLength(0);
      }
    });

    it('a different amount on an existing key is IDEMPOTENCY_CONFLICT (member present or gone) and opens no case', async () => {
      const w = await world();
      await credit(w);
      sim.reset();
      expect((await code(creditPerDiem(w.deps, { ...w.input, amount: usd(2_600n) }, NOW))).code).toBe('IDEMPOTENCY_CONFLICT');
      await db.query('delete from org.member where id = $1', [w.enrolment]);
      expect((await code(creditPerDiem(w.deps, { ...w.input, amount: usd(2_600n) }, NOW))).code).toBe('IDEMPOTENCY_CONFLICT');
      expect(sim.moves).toHaveLength(0);
      expect(await casesOf(stuckCaseKey(w.key))).toHaveLength(0);
    });

    it('a different amount or note under a running credit is IDEMPOTENCY_CONFLICT with no call', async () => {
      const w = await world();
      sim.pendingPayment(w.key);
      await credit(w);
      sim.reset();
      expect((await code(creditPerDiem(w.deps, { ...w.input, amount: usd(2_501n) }, NOW))).code).toBe('IDEMPOTENCY_CONFLICT');
      expect(sim.moves).toHaveLength(0);
      expect(sim.statusReads).toHaveLength(0);
    });

    it('a settled credit is answered from its row even when the flag is off and the home is gone', async () => {
      const w = await world();
      const a = await credit(w);
      sim.reset();
      w.deps.flags = new StaticFlags(undefined, {});
      w.deps.homeOf = async () => undefined;
      expect(await credit(w)).toEqual(a);
      expect(sim.moves).toHaveLength(0);
    });

    it('a resume that needs a call but whose home changed pays nothing and opens the stuck case', async () => {
      const w = await world();
      sim.override = () => new MemberAccountError('PROVIDER_UNAVAILABLE', 'down');
      expect((await code(credit(w))).code).toBe('PROVIDER_UNAVAILABLE');
      sim.reset();
      w.deps.homeOf = async () => 'h:elsewhere1';
      const r = await credit(w);
      expect(r.status).toBe('stuck');
      expect(sim.moves).toHaveLength(0);
      const cs = await casesOf(stuckCaseKey(w.key));
      expect(cs).toHaveLength(1);
      expect(cs[0]!.payload).toMatchObject({ why: 'home_changed' });
      expect(await bal(w.account)).toBe(0n);
    });
  });

  describe('stuck', () => {
    it('PROVIDER_UNAVAILABLE is 503 and leaves the leg for the replay; past the window ONE per_diem_credit_stuck case across two calls and the answer is stuck', async () => {
      const w = await world({ stuckAfterMs: 60_000 });
      let down = true;
      sim.override = () => (down ? new MemberAccountError('PROVIDER_UNAVAILABLE', 'Simulated outage') : undefined);
      expect((await code(credit(w))).code).toBe('PROVIDER_UNAVAILABLE');
      expect((await rowsOf(w.key))[0]!.state).toBe('submitted');
      expect(await casesOf(stuckCaseKey(w.key))).toHaveLength(0);
      const late = new Date(NOW.getTime() + 120_000);
      const a = await credit(w, late);
      const b = await credit(w, late);
      expect(a).toMatchObject({ status: 'stuck' });
      expect(b).toEqual(a);
      const cs = await casesOf(stuckCaseKey(w.key));
      expect(cs).toHaveLength(1);
      expect(cs[0]).toMatchObject({ kind: STUCK_CASE, severity: 'high', dedupe_key: `per-diem-credit:${w.key}`, status: 'open' });
      expect(cs[0]!.payload).toEqual({ transferId: a.transferId, amount: { minor: '2500', currency: 'USD' }, why: 'provider_unavailable' });
      expect(await bal(w.account)).toBe(0n);
      down = false;
      expect((await credit(w, late)).status).toBe('settled');
      expect(await bal(w.account)).toBe(2_500n);
    });

    it('the default window is 24 hours', async () => {
      const w = await world();
      sim.override = () => new MemberAccountError('PROVIDER_UNAVAILABLE', 'down');
      expect((await code(credit(w))).code).toBe('PROVIDER_UNAVAILABLE');
      expect((await code(credit(w, new Date(NOW.getTime() + 23 * 3_600_000)))).code).toBe('PROVIDER_UNAVAILABLE');
      expect(await casesOf(stuckCaseKey(w.key))).toHaveLength(0);
      expect((await credit(w, new Date(NOW.getTime() + 25 * 3_600_000))).status).toBe('stuck');
      expect(await casesOf(stuckCaseKey(w.key))).toHaveLength(1);
    });

    it('pending past the window is stuck with ONE case; a later sent still settles', async () => {
      const w = await world({ stuckAfterMs: 60_000 });
      sim.statusOverride = () => ({ status: 'pending' });
      sim.pendingPayment(w.key);
      expect((await credit(w)).status).toBe('pending');
      expect(await casesOf(stuckCaseKey(w.key))).toHaveLength(0);
      const late = new Date(NOW.getTime() + 120_000);
      expect((await credit(w, late)).status).toBe('stuck');
      expect((await credit(w, late)).status).toBe('stuck');
      const cs = await casesOf(stuckCaseKey(w.key));
      expect(cs).toHaveLength(1);
      expect(cs[0]!.payload).toMatchObject({ why: 'pending_at_bank' });
      sim.statusOverride = undefined;
      expect((await credit(w, late)).status).toBe('settled');
      expect(sim.moves).toHaveLength(1);
    });

    it('a port refusal a retry cannot cure opens the case and answers stuck, with no vendor words', async () => {
      const w = await world();
      sim.override = () => new MemberAccountError('IDEMPOTENCY_CONFLICT', 'The idempotency key was used with different input');
      const r = await credit(w);
      expect(r.status).toBe('stuck');
      const cs = await casesOf(stuckCaseKey(w.key));
      expect(cs).toHaveLength(1);
      expect(cs[0]!.payload).toMatchObject({ why: 'port_refused' });
    });

    it('a credit that staff hold, cancel or reverse makes no call and answers stuck with one case', async () => {
      const w = await world();
      sim.pendingPayment(w.key);
      const a = await credit(w);
      await w.deps.transfers.apply(a.transferId, 'hold', NOW, { reason: 'staff' });
      sim.reset();
      expect((await credit(w)).status).toBe('stuck');
      expect((await credit(w)).status).toBe('stuck');
      expect(sim.moves).toHaveLength(0);
      expect(sim.statusReads).toHaveLength(0);
      const cs = await casesOf(stuckCaseKey(w.key));
      expect(cs).toHaveLength(1);
      expect(cs[0]!.payload).toMatchObject({ why: 'held_by_staff' });
    });
  });

  it('no name, mobile, email, vendor ref or account ref is in an error message, case payload or note', async () => {
    const w = await world({ stuckAfterMs: 1 });
    sim.override = () => new MemberAccountError('PROVIDER_UNAVAILABLE', `vendor said ${w.account} ${w.home}`);
    const late = new Date(NOW.getTime() + 1_000);
    const e = await code(credit(w));
    const s = await credit(w, late);
    const row = (await rowsOf(w.key))[0]!;
    const cs = await casesOf(stuckCaseKey(w.key));
    const text = JSON.stringify([e.message, e.extra, row.note, cs.map((c) => c.payload), s]);
    for (const bad of ['Noa', 'Example', 'owner@', '+1415', w.account, w.home, 'credchap']) expect(text).not.toContain(bad);
  });

  it('with the real perDiemHome: the home is the own approved entity of the institution, and the credit leaves that home', async () => {
    const host = new SimulatorHost();
    const audit = new AuditService(db);
    const kyb = new KybGate(new InstitutionKyb(db, new ApprovalService(db), audit));
    const banking0 = host.simulators['institution-banking'];
    const platform = await banking0.createEntity({ holder: 'platform', institutionId: uuidv7(NOW), legalName: 'holder_platform_subaccounts Israel Global Pay, LLC', ein: '98-7654321', idempotencyKey: 'platform-setup-0001' });
    banking0.decide(platform.entityRef);
    const banking = new InstitutionUsBanking({ db, flags: new StaticFlags(undefined, { 'institutions.usBanking': true }), audit, kyb, registry: host.registry, platformEntityRef: () => platform.entityRef });
    const w = await world();
    await decideKyb(db, w.inst, 'approved');
    await banking.link(w.inst, uuidv7(NOW), { holder: 'institution', usEntity: { legalName: 'ent_ok Friends 1', ein: '12-3456789' } }, 'own-link-credit-0001', '198.51.100.4', NOW);
    const ref = (await banking.account(w.inst))!.ref!;
    await banking.onProviderApplication(ref, banking0.decide(ref), NOW);
    const real = perDiemHome({ banking, kyb, provider: 'simulator' });
    const home = await real(w.inst);
    expect(home).toBe(`h:${ref}`);
    // the student's per-diem lives in that home, under the same provider name
    const enrolment = uuidv7(NOW);
    const party = uuidv7(NOW);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Real Home', $3, 'active')`, [enrolment, w.inst, party]);
    const opened = await sim.openAccount({ subjectId: enrolment, homeRef: home!, owner: { firstName: 'Test', lastName: 'Owner', email: 'real@example.test', mobile: '+14155589999' } }, `open-${enrolment}`);
    if (!('accountRef' in opened)) throw new Error('no account');
    await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: 'simulator', externalId: opened.accountRef });
    sim.fundHome(home!, usd(5_000n));
    sim.reset();
    const key = `allowance:real:2026-12-08:${party}`;
    const r = await creditPerDiem({ ...w.deps, provider: 'simulator', homeOf: real }, { key, enrolmentId: enrolment, amount: usd(1_200n) }, NOW);
    expect(r.status).toBe('settled');
    expect(sim.moves[0]!.input).toMatchObject({ fromRef: home, toRef: opened.accountRef, amount: usd(1_200n) });
    expect(await bal(opened.accountRef)).toBe(1_200n);
    expect(sim.homeBalance(home!).minor).toBe(3_800n);
  });
});

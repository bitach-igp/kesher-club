// TST-INS-029 (T-1291, REQ-INS-029): `payMember` on a per-diem run pays through `creditPerDiem`. Over PGlite, the MemberAccountSimulator
// (a spy counts its moves) and the real `perDiemHome` over a seeded approved own-entity link. A leg that may still land is `pending`, never
// `failed`; a bank refusal is final for its key; nothing is ever posted to the ledger. Money asserts compare bigint.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { MemberAccountError, MemberAccountSimulator, type MoveInput, type MoveResult, type MoveStatusView } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { ApprovalService } from '../../approvals/service.ts';
import { AuditService } from '../../audit/service.ts';
import { StaticFlags } from '../../billing/capabilities.ts';
import { AccountService } from '../../ledger/accounts.ts';
import { PostgresLedger } from '../../ledger/post.ts';
import { linkRef } from '../../ops/external-ref.ts';
import { createTestDatabase, type TestDatabase } from '../../test-db.ts';
import { decideKyb } from '../../test-institution.ts';
import { TransferService } from '../../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF } from '../../wallet/member-accounts.ts';
import { perDiemHome } from '../../wallet/per-diem-home.ts';
import { InstitutionCredit } from '../credit.ts';
import { KybGate } from '../kyb-gate.ts';
import { InstitutionKyb } from '../kyb.ts';
import { InstitutionUsBanking } from '../us-banking.ts';
import { PostgresAllowanceActivities, paymentConflictKey, PAYMENT_CONFLICT_CASE } from './activities.ts';
import { run, transferKey, workflowId } from './workflow.ts';

const NOW = new Date('2026-12-08T08:00:00Z');
const PROVIDER = 'simulator';
const usd = (minor: bigint) => money(minor, 'USD');
const DATE = '2026-12-10';

class SpySim extends MemberAccountSimulator {
  moves: { input: MoveInput; key: string }[] = [];
  down = false;
  statusOverride: (() => MoveStatusView) | undefined;
  override async move(input: MoveInput, key: string): Promise<MoveResult> {
    this.moves.push({ input, key });
    if (this.down) throw new MemberAccountError('PROVIDER_UNAVAILABLE', 'Simulated outage');
    return super.move(input, key);
  }
  override async moveStatus(ref: string) {
    return this.statusOverride?.() ?? super.moveStatus(ref);
  }
}

let db: TestDatabase;
let host: SimulatorHost;
let banking: InstitutionUsBanking;
let acts: PostgresAllowanceActivities;
let transfers: TransferService;
let sim: SpySim;
let flagOn = true;
let clock = NOW;
let n = 0;

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  const approvals = new ApprovalService(db);
  const audit = new AuditService(db);
  const kyb = new KybGate(new InstitutionKyb(db, approvals, audit));
  const bank = host.simulators['institution-banking'];
  const platform = await bank.createEntity({ holder: 'platform', institutionId: uuidv7(NOW), legalName: 'holder_platform_subaccounts Israel Global Pay, LLC', ein: '98-7654321', idempotencyKey: 'platform-setup-0001' });
  bank.decide(platform.entityRef);
  banking = new InstitutionUsBanking({ db, flags: new StaticFlags(undefined, { 'institutions.usBanking': true }), audit, kyb, registry: host.registry, platformEntityRef: () => platform.entityRef });
  const ledger = new PostgresLedger(db);
  const accounts = new AccountService(db, ledger);
  transfers = new TransferService(db);
  sim = new SpySim();
  const flags = { isOn: async (k: string) => k === 'wallet.perDiem' && flagOn, keys: () => ['wallet.perDiem'] } as unknown as StaticFlags;
  acts = new PostgresAllowanceActivities(db, ledger, accounts, approvals, transfers, new InstitutionCredit(db, approvals, audit, kyb), () => clock, {
    flags,
    port: sim,
    provider: PROVIDER,
    kyb,
    homeOf: perDiemHome({ banking, kyb, provider: PROVIDER }),
  });
}, 60_000);
afterAll(async () => db.close());

interface School {
  id: string;
  scheduleId: string;
  home: string;
  wf: string;
}
interface Student {
  party: string;
  enrolment: string;
  account: string | undefined;
}

/** An institution with an approved own-entity link (so a real home), a funded home, and a USD 25.00 schedule over every active member. */
async function school(funds = 10_000n, date = DATE): Promise<School> {
  n += 1;
  const id = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [id]);
  await decideKyb(db, id);
  await banking.link(id, uuidv7(NOW), { holder: 'institution', usEntity: { legalName: `ent_ok Friends ${n}`, ein: '12-3456789' } }, `own-link-${n}-0001`, '198.51.100.4', NOW);
  const ref = (await banking.account(id))!.ref!;
  await banking.onProviderApplication(ref, host.simulators['institution-banking'].decide(ref), NOW);
  const home = `h:${ref}`;
  if (funds > 0n) sim.fundHome(home, usd(funds));
  const scheduleId = uuidv7();
  await db.query(`insert into org.allowance_schedule (id, institution_id, name, amount_minor, currency, cadence, member_filter, created_by) values ($1, $2, 'Weekly', 2500, 'USD', 'weekly', '[]', $3)`, [scheduleId, id, uuidv7()]);
  return { id, scheduleId, home, wf: workflowId(scheduleId, date) };
}

async function student(s: School, withAccount = true): Promise<Student> {
  n += 1;
  const enrolment = uuidv7(NOW);
  const party = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, s.id, party]);
  let account: string | undefined;
  if (withAccount) {
    const opened = await sim.openAccount({ subjectId: enrolment, homeRef: s.home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415559${String(1000 + n)}` } }, `open-${enrolment}`);
    if (!('accountRef' in opened)) throw new Error('no account');
    account = opened.accountRef;
    await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: PROVIDER, externalId: account });
  }
  return { party, enrolment, account };
}

const go = (s: School, date = DATE) => run(acts, s.scheduleId, date, uuidv7());
const keyOf = (s: School, st: Student) => transferKey(s.wf, st.party);
const payment = async (s: School, st: Student) => (await db.query<{ status: string; attempts: number; error: string | null; journal_id: string | null }>('select status, attempts, error, journal_id from org.allowance_payment where workflow_id = $1 and member_party_id = $2', [s.wf, st.party])).rows[0];
const runRow = async (s: School) => (await db.query<{ status: string; failures: number; completed_at: string | null }>('select status, failures, completed_at from org.allowance_run where workflow_id = $1', [s.wf])).rows[0]!;
const journals = async () => (await db.query<{ c: string }>('select count(*)::text as c from ledger.journal')).rows[0]!.c;
const completed = async (s: School) => (await db.query(`select 1 from ops.outbox where type = 'allowance.run.completed' and payload->>'workflowId' = $1`, [s.wf])).rowCount;
const casesOf = async (dedupe: string) => (await db.query<{ kind: string; severity: string; payload: Record<string, unknown> }>('select kind, severity, payload from ops.case where dedupe_key = $1', [dedupe])).rows;
const movesFor = (s: School) => sim.moves.filter((m) => m.key.startsWith(s.wf));
const bal = async (acct: string) => (await sim.account(acct)).balance.minor;

describe('payMember on the per-diem rail (TST-INS-029)', () => {
  it('REQ-INS-029 acceptance: two students, one with a per-diem account, USD 25.00: one port move, the other failed, no journal; a rerun calls nobody', async () => {
    const s = await school();
    const a = await student(s);
    const b = await student(s, false);
    const j0 = await journals();
    sim.moves = [];
    const r = await go(s);
    expect(movesFor(s)).toHaveLength(1);
    expect(movesFor(s)[0]!.input).toMatchObject({ fromRef: s.home, toRef: a.account, amount: usd(2_500n) });
    expect(await bal(a.account!)).toBe(2_500n);
    expect(sim.homeBalance(s.home).minor).toBe(7_500n);
    expect(await payment(s, a)).toMatchObject({ status: 'paid', journal_id: null });
    expect(await payment(s, b)).toMatchObject({ status: 'failed', attempts: 1, error: 'no_per_diem_account' });
    expect(await journals()).toBe(j0);
    expect(await runRow(s)).toMatchObject({ status: 'failed', failures: 1 });
    expect(r).toMatchObject({ status: 'failed', paid: 1, failures: 1 });
    expect(r.total.minor).toBe(2_500n);
    const again = await go(s);
    expect(movesFor(s)).toHaveLength(1);
    expect(await journals()).toBe(j0);
    expect(again).toMatchObject({ status: 'failed', paid: 1, failures: 1 });
    expect(again.total.minor).toBe(2_500n);
    expect(await bal(a.account!)).toBe(2_500n);
  });

  it('INSUFFICIENT_FUNDS: failed after ONE attempt; funding the home and rerunning the date makes NO call and stays failed', async () => {
    const s = await school(100n);
    const a = await student(s);
    sim.moves = [];
    await go(s);
    expect(movesFor(s)).toHaveLength(1);
    expect(await payment(s, a)).toMatchObject({ status: 'failed', attempts: 1, error: 'INSUFFICIENT_FUNDS' });
    expect(await runRow(s)).toMatchObject({ status: 'failed' });
    sim.fundHome(s.home, usd(50_000n));
    await go(s);
    expect(movesFor(s)).toHaveLength(1);
    expect(await payment(s, a)).toMatchObject({ status: 'failed', error: 'INSUFFICIENT_FUNDS' });
    expect(await bal(a.account!)).toBe(0n);
  });

  it('a pending answer is recorded pending (never failed): run running, no completed event; a later run settles it with no second move', async () => {
    const s = await school();
    const a = await student(s);
    sim.pendingPayment(keyOf(s, a));
    sim.moves = [];
    const r = await go(s);
    expect(r).toMatchObject({ status: 'running', pending: 1, failures: 0 });
    expect(await payment(s, a)).toMatchObject({ status: 'pending', error: null, journal_id: null });
    expect(await runRow(s)).toMatchObject({ status: 'running', completed_at: null });
    expect(await completed(s)).toBe(0);
    await go(s);
    expect(movesFor(s)).toHaveLength(1);
    expect(await payment(s, a)).toMatchObject({ status: 'paid' });
    expect(await runRow(s)).toMatchObject({ status: 'completed' });
  });

  it('PROVIDER_UNAVAILABLE is recorded pending, not retried to failure; the run stays running with no completed event; the rerun pays', async () => {
    const s = await school();
    const a = await student(s);
    sim.moves = [];
    sim.down = true;
    const r = await go(s);
    sim.down = false;
    expect(r).toMatchObject({ status: 'running', pending: 1, failures: 0 });
    expect(await payment(s, a)).toMatchObject({ status: 'pending', attempts: 1 });
    expect(await runRow(s)).toMatchObject({ status: 'running' });
    expect(await completed(s)).toBe(0);
    await go(s);
    expect(await payment(s, a)).toMatchObject({ status: 'paid' });
    expect(await bal(a.account!)).toBe(2_500n);
  });

  it('a stuck leg (pending past the window, a case open) is recorded pending, run running, no completed event', async () => {
    const s = await school();
    const a = await student(s);
    sim.statusOverride = () => ({ status: 'pending' });
    sim.pendingPayment(keyOf(s, a));
    await go(s);
    clock = new Date(NOW.getTime() + 25 * 3_600_000);
    const r = await go(s);
    clock = NOW;
    sim.statusOverride = undefined;
    expect(r).toMatchObject({ status: 'running', pending: 1, failures: 0 });
    expect(await payment(s, a)).toMatchObject({ status: 'pending' });
    expect(await casesOf(`per-diem-credit:${keyOf(s, a)}`)).toHaveLength(1);
    expect(await runRow(s)).toMatchObject({ status: 'running', completed_at: null });
    expect(await completed(s)).toBe(0);
  });

  it('the flag off mid-run: a leg already at the bank finishes, a student with none is failed per_diem_off, nothing is on the ledger', async () => {
    const s = await school();
    const a = await student(s);
    sim.pendingPayment(keyOf(s, a));
    await go(s);
    const b = await student(s);
    const j0 = await journals();
    sim.moves = [];
    flagOn = false;
    try {
      await go(s);
    } finally {
      flagOn = true;
    }
    expect(await payment(s, a)).toMatchObject({ status: 'paid' });
    expect(await payment(s, b)).toMatchObject({ status: 'failed', attempts: 1, error: 'per_diem_off' });
    expect(movesFor(s)).toHaveLength(0);
    expect(await bal(b.account!)).toBe(0n);
    expect(await journals()).toBe(j0);
    expect(await runRow(s)).toMatchObject({ status: 'failed' });
  });

  it('a rail-guard conflict (a ledger-made transfer under the key): failed rail_conflict, no port call, its own case', async () => {
    const s = await school();
    const a = await student(s);
    const key = keyOf(s, a);
    const t = await transfers.create({ idempotencyKey: key, kind: 'allowance', toPartyId: a.party, amount: usd(2_500n), note: 'allowance run' }, NOW);
    await transfers.apply(t.id, 'submit', NOW);
    sim.moves = [];
    await go(s);
    expect(await payment(s, a)).toMatchObject({ status: 'failed', attempts: 1, error: 'rail_conflict' });
    expect(movesFor(s)).toHaveLength(0);
    expect(await casesOf(`allowance-rail:${key}`)).toHaveLength(1);
    expect(await casesOf(paymentConflictKey(key))).toHaveLength(0);
    expect((await db.query<{ state: string }>('select state from ops.transfer where id = $1', [t.id])).rows[0]!.state).toBe('submitted');
  });

  it('an idempotency conflict (the key used for another amount): failed idempotency_conflict, ONE case across reruns, no port call, the transfer untouched', async () => {
    const s = await school();
    const a = await student(s);
    const key = keyOf(s, a);
    const t = await transfers.create({ idempotencyKey: key, kind: 'allowance', toPartyId: a.party, amount: usd(900n), note: 'allowance run' }, NOW);
    sim.moves = [];
    await go(s);
    await go(s);
    expect(await payment(s, a)).toMatchObject({ status: 'failed', attempts: 1, error: 'idempotency_conflict' });
    expect(movesFor(s)).toHaveLength(0);
    const cs = await casesOf(paymentConflictKey(key));
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({ kind: PAYMENT_CONFLICT_CASE, severity: 'high', payload: { transferKey: key } });
    expect(await casesOf(`allowance-rail:${key}`)).toHaveLength(0);
    const row = (await db.query<{ state: string; amount_minor: string | number }>('select state, amount_minor from ops.transfer where id = $1', [t.id])).rows[0]!;
    expect(row.state).toBe('created');
    expect(BigInt(row.amount_minor)).toBe(900n);
  });

  it('not_enrolled: a new payment for a party with no enrolment row is failed not_enrolled with no port call', async () => {
    const s = await school();
    const a = await student(s);
    await go(s); // the run has started and the per-diem rail is stored
    const ghost = uuidv7(NOW);
    sim.moves = [];
    await acts.recordRun({ workflowId: s.wf, scheduleId: s.scheduleId, runDate: DATE, memberCount: 1, total: usd(2_500n), members: [{ memberPartyId: ghost }], requiresSecondApproval: false }, 'running');
    await expect(acts.payMember(s.wf, transferKey(s.wf, ghost), ghost, usd(2_500n), 0)).rejects.toMatchObject({ name: 'PaymentRejected', reason: 'not_enrolled' });
    expect(movesFor(s)).toHaveLength(0);
    expect(await payment(s, a)).toMatchObject({ status: 'paid' });
  });

  it('resume first: the enrolment row is gone after the leg was sent: the payment stays pending, never failed', async () => {
    const s = await school();
    const a = await student(s);
    sim.pendingPayment(keyOf(s, a));
    await go(s);
    expect(await payment(s, a)).toMatchObject({ status: 'pending' });
    sim.moves = [];
    await db.query('delete from org.member where id = $1', [a.enrolment]);
    // The preview lists no one now, so the payment is asked for directly, as the workflow would.
    await expect(acts.payMember(s.wf, keyOf(s, a), a.party, usd(2_500n), 0)).resolves.toEqual({ status: 'pending' });
    expect(movesFor(s)).toHaveLength(0);
    expect(await payment(s, a)).toMatchObject({ status: 'pending', error: null });
  });

  it('resume first: the student re-enrolled during a pending leg: the stored enrolment finishes it, paid, one move', async () => {
    const s = await school();
    const a = await student(s);
    sim.pendingPayment(keyOf(s, a));
    await go(s);
    sim.moves = [];
    await db.query(`update org.member set status = 'removed' where id = $1`, [a.enrolment]);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [uuidv7(NOW), s.id, a.party]);
    await go(s);
    expect(await payment(s, a)).toMatchObject({ status: 'paid', error: null });
    expect(movesFor(s)).toHaveLength(0);
    expect(await bal(a.account!)).toBe(2_500n);
    expect(await runRow(s)).toMatchObject({ status: 'completed' });
  });

  it('a stored per_diem rail with no rail options is a plain error (retried), not a final per_diem_off', async () => {
    const s = await school();
    const a = await student(s);
    await go(s);
    const bare = new PostgresAllowanceActivities(db, new PostgresLedger(db), new AccountService(db, new PostgresLedger(db)), new ApprovalService(db), transfers, new InstitutionCredit(db, new ApprovalService(db), new AuditService(db), new KybGate(new InstitutionKyb(db, new ApprovalService(db), new AuditService(db)))), () => clock);
    const err = await bare.payMember(s.wf, keyOf(s, a), a.party, usd(2_500n)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).not.toBe('PaymentRejected');
  });
});

// TST-INS-029 (T-1295, REQ-INS-029): one live allowance attempt per schedule and date. Over PGlite, the MemberAccountSimulator and the real
// activities, with an injected clock. A second start is refused while the latest attempt is live (no end marker, run `running`, started
// less than ALLOWANCE_ATTEMPT_STALE_MS ago) and taken over after that. Two concurrent starts are proven by sequence on PGlite (one
// connection); the real Postgres proof is the desktop apply of T-1287's lock. Money asserts compare bigint.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DomainError, money, uuidv7 } from '@zuz/domain';
import { MemberAccountSimulator } from '@zuz/ports';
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
import { ALLOWANCE_ATTEMPT_STALE_MS, PostgresAllowanceActivities } from './activities.ts';
import { AttemptSuperseded, preview, run, transferKey, workflowId, type Preview } from './workflow.ts';

const T0 = new Date('2026-12-08T08:00:00Z');
const PROVIDER = 'simulator';
const usd = (minor: bigint) => money(minor, 'USD');
const DATE = '2026-12-10';

let now = T0;
let perDiemOn = true;
let db: TestDatabase;
let host: SimulatorHost;
let banking: InstitutionUsBanking;
let acts: PostgresAllowanceActivities;
let ledger: PostgresLedger;
let accounts: AccountService;
let sim: MemberAccountSimulator;
let n = 0;

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  const approvals = new ApprovalService(db);
  const audit = new AuditService(db);
  const kyb = new KybGate(new InstitutionKyb(db, approvals, audit));
  const bank = host.simulators['institution-banking'];
  const platform = await bank.createEntity({ holder: 'platform', institutionId: uuidv7(T0), legalName: 'holder_platform_subaccounts Israel Global Pay, LLC', ein: '98-7654321', idempotencyKey: 'platform-setup-0001' });
  bank.decide(platform.entityRef);
  banking = new InstitutionUsBanking({ db, flags: new StaticFlags(undefined, { 'institutions.usBanking': true }), audit, kyb, registry: host.registry, platformEntityRef: () => platform.entityRef });
  ledger = new PostgresLedger(db);
  accounts = new AccountService(db, ledger);
  sim = new MemberAccountSimulator();
  const flags = { isOn: async (k: string) => k === 'wallet.perDiem' && perDiemOn, keys: () => ['wallet.perDiem'] } as unknown as StaticFlags;
  const homeOf = perDiemHome({ banking, kyb, provider: PROVIDER });
  acts = new PostgresAllowanceActivities(db, ledger, accounts, approvals, new TransferService(db), new InstitutionCredit(db, approvals, audit, kyb), () => now, { flags, port: sim, provider: PROVIDER, kyb, homeOf });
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
}

async function school(): Promise<School> {
  n += 1;
  const id = uuidv7(T0);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [id]);
  await decideKyb(db, id);
  await banking.link(id, uuidv7(T0), { holder: 'institution', usEntity: { legalName: `ent_ok Friends ${n}`, ein: '12-3456789' } }, `own-link-${n}-0001`, '198.51.100.4', T0);
  const ref = (await banking.account(id))!.ref!;
  await banking.onProviderApplication(ref, host.simulators['institution-banking'].decide(ref), T0);
  const home = `h:${ref}`;
  sim.fundHome(home, usd(100_000n));
  const scheduleId = uuidv7();
  await db.query(`insert into org.allowance_schedule (id, institution_id, name, amount_minor, currency, cadence, member_filter, created_by) values ($1, $2, 'Weekly', 2500, 'USD', 'weekly', '[]', $3)`, [scheduleId, id, uuidv7()]);
  return { id, scheduleId, home, wf: workflowId(scheduleId, DATE) };
}

async function student(s: School): Promise<Student> {
  n += 1;
  const party = uuidv7(T0);
  const enrolment = uuidv7(T0);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, s.id, party]);
  const opened = await sim.openAccount({ subjectId: enrolment, homeRef: s.home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415559${String(1000 + n)}` } }, `open-${enrolment}`);
  if (!('accountRef' in opened)) throw new Error('no account');
  await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: PROVIDER, externalId: opened.accountRef });
  return { party, enrolment };
}

const keyOf = (s: School, st: Student) => transferKey(s.wf, st.party);
const markers = async (kind: string, s: School) => (await db.query<{ seq: number; value: string }>('select seq, value from ops.workflow_marker where kind = $1 and subject_id = $2 order by seq', [kind, s.scheduleId])).rows;
const runRow = async (s: School) => (await db.query<{ status: string }>('select status from org.allowance_run where workflow_id = $1', [s.wf])).rows[0]!;
const rowCount = async (s: School) => Number((await db.query<{ c: string }>('select count(*)::text as c from org.allowance_payment where workflow_id = $1', [s.wf])).rows[0]!.c);
const bankMoves = async (s: School) => Number((await db.query<{ c: string }>(`select count(*)::text as c from ops.transfer where idempotency_key like $1 and state in ('submitted', 'pending', 'settled')`, [`${s.wf}:%`])).rows[0]!.c);
const bal = async (st: Student) => {
  const ref = (await db.query<{ external_id: string }>('select external_id from ops.external_ref where entity_type = $1 and entity_id = $2', [PERDIEM_ACCOUNT_REF, st.enrolment])).rows[0]!.external_id;
  return (await sim.account(ref)).balance.minor;
};
const outbox = async (s: School) => Number((await db.query<{ c: string }>(`select count(*)::text as c from ops.outbox where type = 'allowance.run.completed' and payload->>'workflowId' = $1`, [s.wf])).rows[0]!.c);
const approvalState = async (s: School) => (await db.query(`select r.status, r.required, (select count(*) from ops.approval_decision d where d.request_id = r.id)::int as decisions from ops.approval_request r where r.subject = $1`, [s.wf])).rows;

const begin = async (s: School): Promise<{ p: Preview; attempt: number }> => {
  const p = await preview(acts, s.scheduleId, DATE);
  return { p, attempt: await acts.startRun(p) };
};
const refused = async (promise: Promise<unknown>) => {
  const e = await promise.then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(DomainError);
  expect(e).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', extra: { reason: 'run_in_progress' } });
};

describe('one live allowance attempt per schedule and date (TST-INS-029, T-1295)', () => {
  it('the stale age is one named constant of one hour', () => {
    expect(ALLOWANCE_ATTEMPT_STALE_MS).toBe(3_600_000);
  });

  it('a second run() while the first is live: 409 run_in_progress, no attempt 1, no payment by it, no status or approval change', async () => {
    now = T0;
    const s = await school();
    const a = await student(s);
    const first = await begin(s);
    expect(first.attempt).toBe(0);
    const requester = uuidv7();
    expect(await acts.isApproved(s.wf, usd(2_500n), requester)).toBe(true);
    const before = { run: await runRow(s), approvals: await approvalState(s) };
    expect(before.approvals.length).toBe(1);
    now = new Date(T0.getTime() + 60_000);
    await refused(run(acts, s.scheduleId, DATE, requester));
    expect(await markers(`allowance_started:${DATE}`, s)).toEqual([{ seq: 0, value: String(T0.getTime()) }]);
    expect(await runRow(s)).toEqual(before.run);
    expect(await approvalState(s)).toEqual(before.approvals);
    expect(await rowCount(s)).toBe(0);
    expect(await bankMoves(s)).toBe(0);
    expect(await bal(a)).toBe(0n);
    // The refused call changed nothing about the first attempt: it still pays.
    expect((await acts.payMember(s.wf, keyOf(s, a), a.party, usd(2_500n), 0)).status).toBe('paid');
    expect(await bal(a)).toBe(2_500n);
  });

  it('the threshold, both sides: live at 1 hour minus 1 ms, taken over at exactly 1 hour', async () => {
    now = T0;
    const s = await school();
    await student(s);
    await begin(s);
    now = new Date(T0.getTime() + ALLOWANCE_ATTEMPT_STALE_MS - 1);
    await refused(begin(s));
    expect((await markers(`allowance_started:${DATE}`, s)).map((m) => m.seq)).toEqual([0]);
    now = new Date(T0.getTime() + ALLOWANCE_ATTEMPT_STALE_MS);
    expect((await begin(s)).attempt).toBe(1);
    expect(await markers(`allowance_started:${DATE}`, s)).toEqual([
      { seq: 0, value: String(T0.getTime()) },
      { seq: 1, value: String(now.getTime()) },
    ]);
  });

  it('a takeover after the stale age: attempt 1 starts, and attempt 0 stops at its next payMember (T-1292), paying nobody', async () => {
    now = T0;
    const s = await school();
    const a = await student(s);
    const first = await begin(s);
    now = new Date(T0.getTime() + ALLOWANCE_ATTEMPT_STALE_MS + 1);
    const second = await begin(s);
    expect(second.attempt).toBe(1);
    await expect(acts.payMember(s.wf, keyOf(s, a), a.party, usd(2_500n), first.attempt)).rejects.toBeInstanceOf(AttemptSuperseded);
    expect(await bal(a)).toBe(0n);
    expect(await bankMoves(s)).toBe(0);
    expect((await acts.payMember(s.wf, keyOf(s, a), a.party, usd(2_500n), second.attempt)).status).toBe('paid');
    expect(await bal(a)).toBe(2_500n);
  });

  it('after the first ends with a pending payment (ended marker seq 0): a rerun starts attempt 1, even inside the hour', async () => {
    now = T0;
    const s = await school();
    const a = await student(s);
    sim.pendingPayment(keyOf(s, a));
    const r = await run(acts, s.scheduleId, DATE, uuidv7());
    expect(r).toMatchObject({ status: 'running', pending: 1, attempt: 0 });
    expect(await markers(`allowance_ended:${DATE}`, s)).toEqual([{ seq: 0, value: 'pending' }]);
    now = new Date(T0.getTime() + 60_000);
    const again = await run(acts, s.scheduleId, DATE, uuidv7());
    expect(again.attempt).toBe(1);
    expect((await markers(`allowance_started:${DATE}`, s)).map((m) => m.seq)).toEqual([0, 1]);
  });

  it('the ended marker is read for the LATEST attempt: attempt 0 ended, attempt 1 is live, so a third start is refused', async () => {
    now = T0;
    const s = await school();
    const a = await student(s);
    sim.pendingPayment(keyOf(s, a));
    await run(acts, s.scheduleId, DATE, uuidv7());
    now = new Date(T0.getTime() + 60_000);
    expect((await begin(s)).attempt).toBe(1);
    now = new Date(T0.getTime() + 120_000);
    await refused(begin(s));
    expect((await markers(`allowance_started:${DATE}`, s)).map((m) => m.seq)).toEqual([0, 1]);
  });

  it('after the run closed completed: a rerun starts attempt 1 and closes with its own event', async () => {
    now = T0;
    const s = await school();
    const a = await student(s);
    expect(await run(acts, s.scheduleId, DATE, uuidv7())).toMatchObject({ status: 'completed', attempt: 0, paid: 1 });
    expect(await runRow(s)).toMatchObject({ status: 'completed' });
    now = new Date(T0.getTime() + 1_000);
    expect(await run(acts, s.scheduleId, DATE, uuidv7())).toMatchObject({ status: 'completed', attempt: 1, paid: 1 });
    expect(await outbox(s)).toBe(2);
    expect(await bal(a)).toBe(2_500n);
  });

  it('after the run closed failed: a rerun starts attempt 1', async () => {
    now = T0;
    const s = await school();
    await student(s);
    // A member the school lists but whose per-diem account is gone: the payment is refused for good and the run closes failed.
    await db.query(`delete from ops.external_ref where entity_type = $1 and entity_id in (select id from org.member where institution_id = $2)`, [PERDIEM_ACCOUNT_REF, s.id]);
    expect(await run(acts, s.scheduleId, DATE, uuidv7())).toMatchObject({ status: 'failed', attempt: 0, failures: 1 });
    now = new Date(T0.getTime() + 1_000);
    expect((await begin(s)).attempt).toBe(1);
  });

  it('a stale attempt that never reached `running` is not live: only a `running` run counts', async () => {
    now = T0;
    const s = await school();
    await student(s);
    await begin(s);
    await db.query(`update org.allowance_run set status = 'failed' where workflow_id = $1`, [s.wf]);
    now = new Date(T0.getTime() + 1_000);
    expect((await begin(s)).attempt).toBe(1);
  });

  it('two concurrent starts of one date: exactly one attempt is written, the other answers 409', async () => {
    now = T0;
    const s = await school();
    await student(s);
    const p = await preview(acts, s.scheduleId, DATE);
    const results = await Promise.allSettled([acts.startRun(p), acts.startRun(p)]);
    expect(results.filter((r) => r.status === 'fulfilled').length).toBe(1);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', extra: { reason: 'run_in_progress' } });
    expect(await markers(`allowance_started:${DATE}`, s)).toEqual([{ seq: 0, value: String(T0.getTime()) }]);
  });

  it('a start time that is not a number counts as stale: the start takes over rather than blocking the date for good', async () => {
    now = T0;
    const s = await school();
    await student(s);
    await begin(s);
    await db.query(`update ops.workflow_marker set value = 'garbled' where kind = $1 and subject_id = $2 and seq = 0`, [`allowance_started:${DATE}`, s.scheduleId]);
    expect((await begin(s)).attempt).toBe(1);
  });

  it('the ledger rail is unchanged: two starts behave as today (a second start is an attempt, not a 409)', async () => {
    now = T0;
    perDiemOn = false;
    try {
      const s = await school();
      await student(s);
      const master = await accounts.institutionAccount(s.id, 'USD');
      const partner = await accounts.systemAccount('partner_settlement', 'USD');
      await ledger.post({ idempotencyKey: `fund-${s.id}`, kind: 'deposit', postings: [{ accountId: partner, currency: 'USD', amountMinor: 10_000n }, { accountId: master, currency: 'USD', amountMinor: -10_000n }], metadata: { institutionId: s.id } });
      expect((await begin(s)).attempt).toBe(0);
      expect((await markers('allowance_rail', s)).map((m) => m.value)).toEqual(['ledger']);
      now = new Date(T0.getTime() + 60_000);
      expect((await begin(s)).attempt).toBe(1);
    } finally {
      perDiemOn = true;
    }
  });
});

// TST-NOT-001 PerDiemNotices (T-1223, REQ-NOT-001, REQ-CRD-005): one money notice per posted row of a per-diem account, never two, behind
// `wallet.perDiem`. Over the MemberAccountSimulator, the NotifySimulator behind a real NotifyService and the Postgres preference store, in PGlite.
// Each test uses its own provider name, so the sweeps of different tests never see each other's accounts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { fixedClock, MemberAccountError, MemberAccountSimulator, NotifyError, NotifyService, NotifySimulator, type AdvanceableClock, type Delivery, type MemberAccountPort, type MemberAccountTransaction, type Notification } from '@zuz/ports';
import type { UserAccount } from '../auth/repository.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { linkRef } from '../ops/external-ref.ts';
import { PostgresPreferenceStore } from '../notify/preferences.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { CREDIT_TEMPLATE, DEBIT_TEMPLATE, noticeHash, noticeKey, noticeSubjectId, NOTICE_MARKER_KIND, PerDiemNotices } from './per-diem-notices.ts';

const T0 = '2026-12-07T09:00:00Z';
const NOW = new Date('2026-12-07T09:30:00Z');
const USD = (n: bigint) => money(n, 'USD');

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(() => db.close());

class Bank extends MemberAccountSimulator {
  listCalls = 0;
  unavailable = new Set<string>();
  failWith: Error | undefined;
  override async *transactions(input: { accountRef: string; from: string; to: string }): AsyncGenerator<MemberAccountTransaction> {
    this.listCalls += 1;
    if (this.unavailable.has(input.accountRef)) throw this.failWith ?? new MemberAccountError('PROVIDER_UNAVAILABLE', 'The bank is unavailable');
    yield* super.transactions(input);
  }
}

class FlakySms extends NotifySimulator {
  failNext = 0;
  failedDeliveries = 0;
  override async send(n: Notification, key: string): Promise<Delivery> {
    if (this.failedDeliveries > 0) {
      this.failedDeliveries -= 1;
      return { messageId: 'msg-failed', channel: n.channel, status: 'failed', failureCode: 'RATE_LIMITED' };
    }
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new NotifyError('PROVIDER_UNAVAILABLE', 'Simulated channel outage');
    }
    return super.send(n, key);
  }
}

let seq = 0;
let phones = 0;
const world = (o: { flag?: boolean; lookbackMs?: number; notifyAt?: () => Date } = {}) => {
  const provider = `bank${++seq}`;
  const clock = fixedClock(T0) as AdvanceableClock;
  const bank = new Bank(clock);
  const sms = new FlakySms();
  const users = new Map<string, UserAccount>();
  const notify = new NotifyService(sms, new PostgresPreferenceStore(db), o.notifyAt ?? (() => NOW));
  const sweeper = (port: MemberAccountPort | 'none' = bank) =>
    new PerDiemNotices({
      db,
      flags: new StaticFlags(undefined, { 'wallet.perDiem': o.flag ?? true }),
      port: port === 'none' ? undefined : port,
      provider,
      identity: { findUser: async (id) => users.get(id) },
      notify,
      ...(o.lookbackMs ? { lookbackMs: o.lookbackMs } : {}),
    });
  const homeRef = `h:chap${seq}`;
  bank.fundHome(homeRef, USD(1_000_000n));
  /** An enrolment with an open per-diem account linked under this world's provider. */
  const student = async (s: { status?: string; phone?: string | null } = {}) => {
    const inst = uuidv7(NOW);
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [inst]);
    const party = uuidv7(NOW);
    const enrolment = uuidv7(NOW);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, $4)`, [enrolment, inst, party, s.status ?? 'active']);
    const opened = await bank.openAccount(
      { subjectId: enrolment, homeRef, owner: { firstName: 'Test', lastName: 'Owner', email: `o${seq}-${phones}@example.test`, mobile: `+1415555${String(2000 + ++phones)}` } },
      `perdiem-account:${enrolment}`,
    );
    if (opened.status === 'owner_rejected') throw new Error('unexpected');
    await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider, externalId: opened.accountRef });
    const phone = s.phone === null ? undefined : (s.phone ?? `+97250${String(1000000 + phones)}`);
    if (phone) users.set(party, { partyId: party, phone, status: 'active', roles: [], createdAt: T0 });
    return { enrolment, party, accountRef: opened.accountRef, phone };
  };
  return { provider, clock, bank, sms, homeRef, sweeper, student };
};

const count = async (sql: string) => Number((await db.query<{ n: string }>(sql)).rows[0]!.n);

describe('PerDiemNotices (T-1223)', () => {
  it('flag off, and no port, make NO vendor call and send nothing', async () => {
    const off = world({ flag: false });
    const s = await off.student();
    off.bank.credit(s.accountRef, USD(500n));
    expect(await off.sweeper().sweep(NOW)).toEqual({ scanned: 0, sent: 0, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0 });
    expect(off.bank.listCalls).toBe(0);
    expect(off.sms.sent).toHaveLength(0);

    const on = world();
    const t = await on.student();
    on.bank.credit(t.accountRef, USD(500n));
    expect(await on.sweeper('none').sweep(NOW)).toEqual({ scanned: 0, sent: 0, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0 });
    expect(on.bank.listCalls).toBe(0);
    expect(on.sms.sent).toHaveLength(0);
  });

  it('a debit and a credit each send ONE notice with the right template, amount and currency, and no memo', async () => {
    const w = world();
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(2500n));
    const mv = await w.bank.move({ fromRef: s.accountRef, toRef: w.homeRef, amount: USD(1234n), memo: 'Dinner with Dana Cohen' }, 'move-key-0001');
    expect(mv.status).toBe('sent');
    const r = await w.sweeper().sweep(NOW);
    expect(r).toEqual({ scanned: 2, sent: 2, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0 });
    expect(w.sms.sent).toHaveLength(2);
    const credit = w.sms.sent.find((n) => n.template === CREDIT_TEMPLATE)!;
    const debit = w.sms.sent.find((n) => n.template === DEBIT_TEMPLATE)!;
    expect(credit).toMatchObject({ channel: 'sms', to: s.phone, locale: 'en', category: 'money', data: { amount: '2500', currency: 'USD' } });
    expect(debit).toMatchObject({ channel: 'sms', to: s.phone, locale: 'en', category: 'money', data: { amount: '1234', currency: 'USD' } });
    expect(JSON.stringify(w.sms.sent)).not.toMatch(/Dana|Dinner|Credit|d:chap|Noa/);
  });

  it('a second sweep sends nothing new', async () => {
    const w = world();
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(700n));
    expect((await w.sweeper().sweep(NOW)).sent).toBe(1);
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 0 });
    expect(w.sms.sent).toHaveLength(1);
  });

  // Passes because both sweepers share ONE NotifySimulator (one in-memory key store); see the card's Review notes.
  it('two sweeps racing over the same rows send each notice once (the claim decides)', async () => {
    const w = world();
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(100n));
    w.bank.credit(s.accountRef, USD(200n));
    const [a, b] = await Promise.all([w.sweeper().sweep(NOW), w.sweeper().sweep(NOW)]);
    expect(w.sms.sent).toHaveLength(2);
    expect(a.sent + b.sent).toBe(2);
    expect(await count(`select count(*) n from ops.workflow_marker where kind = '${NOTICE_MARKER_KIND}' and value = '${s.enrolment}'`)).toBe(2);
  });

  it('a row older than the lookback is not read', async () => {
    const w = world({ lookbackMs: 60 * 60_000 });
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(100n)); // posted at T0
    const later = new Date(NOW.getTime() + 2 * 3_600_000);
    expect(await w.sweeper().sweep(later)).toMatchObject({ scanned: 0, sent: 0 });
    expect(w.sms.sent).toHaveLength(0);
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 1 });
  });

  it('a member who opted out of money gets nothing and the row is marked (suppressed is an answer)', async () => {
    const w = world();
    const s = await w.student();
    await new PostgresPreferenceStore(db).set(s.party, { optOut: ['money'] }, NOW);
    w.bank.credit(s.accountRef, USD(100n));
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 0, failed: 0 });
    expect(w.sms.sent).toHaveLength(0);
    const h = noticeHash(w.provider, (await collect(w.bank, s.accountRef))[0]!.transactionRef);
    expect(await count(`select count(*) n from ops.workflow_marker where kind = '${NOTICE_MARKER_KIND}' and claim = '${h}'`)).toBe(1);
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 0 });
  });

  it('quiet hours defer through NotifyService: the row is left UNMARKED and a sweep after quiet hours sends it once', async () => {
    let at = new Date('2026-12-07T21:30:00Z'); // 23:30 in Asia/Jerusalem
    const w = world({ notifyAt: () => at });
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(100n));
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 0, deferred: 1, failed: 0 });
    expect(w.sms.sent).toHaveLength(0);
    expect(await count(`select count(*) n from ops.workflow_marker where kind = '${NOTICE_MARKER_KIND}' and value = '${s.enrolment}'`)).toBe(0);
    at = new Date('2026-12-08T06:00:00Z'); // 08:00, quiet hours over
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 1, deferred: 0 });
    expect(w.sms.sent).toHaveLength(1);
    expect(await count(`select count(*) n from ops.workflow_marker where kind = '${NOTICE_MARKER_KIND}' and value = '${s.enrolment}'`)).toBe(1);
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 0, deferred: 0 });
  });

  it('a notify failure leaves the row for the next sweep, which sends it once', async () => {
    const w = world();
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(100n));
    w.sms.failNext = 1;
    expect(await w.sweeper().sweep(NOW)).toEqual({ scanned: 1, sent: 0, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 1 });
    expect(w.sms.sent).toHaveLength(0);
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 1, failed: 0 });
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 0 });
    expect(w.sms.sent).toHaveLength(1);
  });

  it('a delivery the channel reports failed is permanent: counted as failed, marked, never retried', async () => {
    const w = world();
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(100n));
    w.sms.failedDeliveries = 1;
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 0, failed: 1 });
    expect(await count(`select count(*) n from ops.workflow_marker where kind = '${NOTICE_MARKER_KIND}' and value = '${s.enrolment}'`)).toBe(1);
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 0, failed: 0 });
    expect(w.sms.sent).toHaveLength(0);
  });

  it('one account answering PROVIDER_UNAVAILABLE does not stop the others', async () => {
    const w = world();
    const a = await w.student();
    const b = await w.student();
    w.bank.credit(a.accountRef, USD(100n));
    w.bank.credit(b.accountRef, USD(200n));
    w.bank.unavailable.add(a.accountRef);
    expect(await w.sweeper().sweep(NOW)).toEqual({ scanned: 1, sent: 1, unavailable: 1, unavailableCodes: { PROVIDER_UNAVAILABLE: 1 }, deferred: 0, failed: 0 });
    expect(w.sms.sent.map((n) => n.to)).toEqual([b.phone]);
    w.bank.unavailable.clear();
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 1 });
    expect(w.sms.sent.map((n) => n.to)).toEqual([b.phone, a.phone]);
  });

  it('a listing error with no code is counted as UNKNOWN, never by message', async () => {
    const w = world();
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(100n));
    w.bank.unavailable.add(s.accountRef);
    w.bank.failWith = new Error('secret ref d:chap1:123');
    const r = await w.sweeper().sweep(NOW);
    expect(r.unavailableCodes).toEqual({ UNKNOWN: 1 });
    expect(JSON.stringify(r)).not.toContain('secret');
  });

  it('an enrolment that is removed (or has no party) gets nothing', async () => {
    const w = world();
    const gone = await w.student({ status: 'removed' });
    w.bank.credit(gone.accountRef, USD(100n));
    expect(await w.sweeper().sweep(NOW)).toEqual({ scanned: 0, sent: 0, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0 });
    expect(w.bank.listCalls).toBe(0);
    expect(w.sms.sent).toHaveLength(0);
  });

  it('a member with no phone is skipped and marked, and not retried', async () => {
    const w = world();
    const s = await w.student({ phone: null });
    w.bank.credit(s.accountRef, USD(100n));
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 0, failed: 0 });
    expect(await count(`select count(*) n from ops.workflow_marker where kind = '${NOTICE_MARKER_KIND}' and value = '${s.enrolment}'`)).toBe(1);
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 0 });
    expect(w.sms.sent).toHaveLength(0);
  });

  it('a marker holds the hash and the enrolment id, never a phone, name or vendor ref', async () => {
    const w = world();
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(100n));
    await w.sweeper().sweep(NOW);
    const row = (await collect(w.bank, s.accountRef))[0]!;
    const h = noticeHash(w.provider, row.transactionRef);
    const m = (await db.query<{ subject_id: string; value: string; claim: string }>(`select subject_id, value, claim from ops.workflow_marker where kind = $1 and claim = $2`, [NOTICE_MARKER_KIND, h])).rows;
    expect(m).toEqual([{ subject_id: noticeSubjectId(h), value: s.enrolment, claim: h }]);
    expect(noticeSubjectId(h)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(JSON.stringify(m)).not.toContain(s.phone!);
    expect(JSON.stringify(m)).not.toContain(row.transactionRef);
    expect(noticeKey(h)).toBe(`perdiem-txn:${h}`);
  });

  it('writes no journal row and no ops.transfer row', async () => {
    const journals = await count('select count(*) n from ledger.journal');
    const transfers = await count('select count(*) n from ops.transfer');
    const w = world();
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(100n));
    await w.sweeper().sweep(NOW);
    expect(await count('select count(*) n from ledger.journal')).toBe(journals);
    expect(await count('select count(*) n from ops.transfer')).toBe(transfers);
  });
});

async function collect(bank: MemberAccountPort, accountRef: string): Promise<MemberAccountTransaction[]> {
  const out: MemberAccountTransaction[] = [];
  for await (const r of bank.transactions({ accountRef, from: '2026-12-01T00:00:00Z', to: '2026-12-31T00:00:00Z' })) out.push(r);
  return out;
}

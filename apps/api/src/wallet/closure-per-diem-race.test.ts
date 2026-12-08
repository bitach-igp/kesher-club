// TST-WAL-012 (T-1335, REQ-WAL-012): the closure sets `closed` in one transaction under `for update` on the member's identity.user_account row,
// after re-reading the per-diem refs and the unresolved per-diem money on that transaction. PGlite runs one transaction at a time, so each
// interleaving is made by a port wrapper whose `account` (the last bank read before settle()'s transaction) performs the racing write and then
// answers `closed`; the real two-connection lock is proven on Postgres by T-1336's probe. A db wrapper records every statement by client
// (the closure transaction's or the pool's) with a marker at each commit, to prove the case writes come after the commit and no port call sits inside.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, Secret, uuidv7 } from '@zuz/domain';
import { fixedClock, MemberAccountSimulator, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type MemberAccountView } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { SocialTokenRevoker } from '../auth/social.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { linkRef } from '../ops/external-ref.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import { PER_DIEM_CLOSURE_CASE, perDiemClosureCaseKey } from './closure.ts';
import { runLoad } from './loads.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { creditNote } from './per-diem-credit.ts';

const NOW = new Date('2026-12-08T09:00:00Z');
const PROVIDER = 'simulator';
const HOME = 'h:chap1';

/** The simulator with a hook that runs once, on the n-th `account` read after it is armed, before that read answers. */
class Bank extends MemberAccountSimulator {
  private armed: { left: number; run: () => Promise<void> } | undefined;
  reads = 0;
  armOnRead(n: number, run: () => Promise<void>): void {
    this.armed = { left: n, run };
  }
  override async account(ref: string): Promise<MemberAccountView> {
    this.reads += 1;
    if (this.armed && --this.armed.left === 0) {
      const { run } = this.armed;
      this.armed = undefined;
      await run();
    }
    return super.account(ref);
  }
}

interface Ev {
  tx: number | undefined; // undefined: the pool
  sql: string;
}
/** Records every statement by client, a COMMIT marker (tx set) after each transaction, and runs `beforeCommit` on a transaction that took the user-row lock. */
class Recorder {
  events: Ev[] = [];
  private nextTx = 1;
  beforeCommit: ((raw: SqlClient) => Promise<void>) | undefined;
  private readonly base: Database;
  constructor(base: Database) {
    this.base = base;
  }
  readonly db: Database = {
    query: (t, p) => {
      this.events.push({ tx: undefined, sql: t });
      return this.base.query(t, p);
    },
    transaction: async <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> => {
      const id = this.nextTx++;
      let locked = false;
      const out = await this.base.transaction(async (raw) => {
        const r = await fn({
          query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
            this.events.push({ tx: id, sql: t });
            if (/identity\.user_account[\s\S]*for update/i.test(t)) locked = true;
            return raw.query<R>(t, p);
          },
        });
        if (locked && this.beforeCommit) await this.beforeCommit(raw);
        return r;
      });
      this.events.push({ tx: id, sql: 'COMMIT' });
      return out;
    },
  };
  /** The closure transaction's id: the one that ran `for update` on identity.user_account. */
  closureTx(): number | undefined {
    return this.events.find((e) => e.tx !== undefined && /identity\.user_account[\s\S]*for update/i.test(e.sql))?.tx;
  }
  reset(): void {
    this.events = [];
  }
}

let db: TestDatabase;
let host: SimulatorHost;
const bank = new Bank(fixedClock('2026-12-01T00:00:00Z'));
let app: App;
let recorded: App;
let erasing: App;
let rec: Recorder;
let institutionId: string;
let seq = 0;
let signing: Awaited<ReturnType<typeof generateSigningKey>>;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

interface Member {
  partyId: string;
  access: string;
  stepUp: string;
  device: SimPasskeyDevice;
}

async function register(a: App, phone: string): Promise<Member> {
  const s = a.services;
  const started = await s.otp.start({ phone, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Dana' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Dana', response: await device.register(r1.options!) });
  const access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  const stepUp = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
  return { partyId: principal.partyId, access, stepUp, device };
}
const member = (a: App = app) => register(a, `+1212555${String(2000 + seq++)}`);

const close = (m: Member, a: App = app) => dispatch(a, { method: 'POST', url: '/v1/me/closure', headers: { authorization: `Bearer ${m.access}`, 'idempotency-key': `closure-${uuidv7()}`, 'x-step-up': m.stepUp }, rawBody: '', now: NOW });

async function enrol(m: Member): Promise<string> {
  const id = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [id, institutionId, m.partyId]);
  return id;
}
/** An enrolment with a per-diem account CLOSED at the simulated bank, stored as T-1162 stores it: only the racing write can block. */
async function perDiem(m: Member): Promise<{ enrolmentId: string; ref: string }> {
  const enrolmentId = await enrol(m);
  seq += 1;
  const opened = await bank.openAccount({ subjectId: enrolmentId, homeRef: HOME, owner: { firstName: 'Noa', lastName: 'Example', email: `race${seq}@example.test`, mobile: `+97250126${String(1000 + seq)}` } }, `open-${enrolmentId}`);
  if (!('accountRef' in opened)) throw new Error('owner rejected');
  bank.setStatus(opened.accountRef, 'closed');
  await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolmentId, provider: PROVIDER, externalId: opened.accountRef });
  return { enrolmentId, ref: opened.accountRef };
}
/** What the racing writer does: a second enrolment of the member whose per-diem ref is stored. */
async function lateRef(m: Member): Promise<string> {
  const id = await enrol(m);
  await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: id, provider: PROVIDER, externalId: `late-${id}` });
  return id;
}
/** What the racing writer does: an allowance leg to the member, created and submitted (not ended). */
async function lateCredit(m: Member, enrolmentId: string): Promise<void> {
  const t = new TransferService(db);
  const x = await t.create({ idempotencyKey: `allowance:t1335:${uuidv7(NOW)}:${m.partyId}`, kind: 'allowance', toPartyId: m.partyId, amount: money(2_500n, 'USD'), note: creditNote(enrolmentId, HOME) }, NOW);
  await t.apply(x.id, 'submit', NOW, { reason: 'racing credit' });
}

const userRow = async (m: Member) => (await db.query<{ status: string; erased_at: Date | null; passkeys: number }>(`select status::text, erased_at, (select count(*)::int from identity.passkey p where p.party_id = u.party_id) as passkeys from identity.user_account u where party_id = $1`, [m.partyId])).rows[0]!;
const closedRows = async (m: Member) => (await db.query<{ n: number }>(`select count(*)::int as n from audit.entry where action = 'account.closed' and subject = $1`, [m.partyId])).rows[0]!.n;
const cases = async (m: Member) => (await db.query<{ status: string; payload: { why?: string; enrolmentIds?: string[] } }>(`select status::text, payload from ops.case where kind = $1 and dedupe_key = $2`, [PER_DIEM_CLOSURE_CASE, perDiemClosureCaseKey(m.partyId)])).rows;
const caseCount = async (m: Member) => (await cases(m)).length;

function build(extra: object = {}, flags: Record<string, boolean> = { 'wallet.enabled': true }): App {
  return createApp({ db, registry: host.registry, market: 'US', signingKey: signing, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, flags), pii, identity: new PostgresIdentityRepository(db, pii), ...extra });
}

beforeAll(async () => {
  db = await createTestDatabase();
  signing = await generateSigningKey();
  host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  host.registry.register('member-account', PROVIDER, () => bank);
  host.registry.bind({ capability: 'member-account', market: 'US', provider: PROVIDER, mode: 'sandbox' });
  app = build();
  rec = new Recorder(db);
  recorded = build({ db: rec.db, identity: new PostgresIdentityRepository(rec.db, pii) });
  erasing = build({ identity: new PostgresIdentityRepository(db, pii) }, { 'wallet.enabled': true, 'phase1.accountErasure': true });
  institutionId = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
}, 60_000);
afterAll(async () => db.close());
afterEach(() => {
  vi.restoreAllMocks();
  rec.reset();
  rec.beforeCommit = undefined;
});

describe('TST-WAL-012: the closure orders itself against a per-diem start', () => {
  it('a ref for a second enrolment inserted during the bank read blocks: account_open, user active, no closed audit row', async () => {
    const m = await member();
    await perDiem(m);
    let late = '';
    bank.armOnRead(2, async () => void (late = await lateRef(m)));
    const r = await close(m);
    expect(r.body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect((await userRow(m)).status).toBe('active');
    expect(await closedRows(m)).toBe(0);
    const c = await cases(m);
    expect(c).toHaveLength(1);
    expect(c[0]!.payload.why).toBe('account_open');
    expect(c[0]!.payload.enrolmentIds).toContain(late);
  });

  it('an allowance leg created and submitted during the bank read blocks: money_in_flight', async () => {
    const m = await member();
    const e = await perDiem(m);
    bank.armOnRead(2, () => lateCredit(m, e.enrolmentId));
    const r = await close(m);
    expect(r.body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect((await userRow(m)).status).toBe('active');
    expect(await closedRows(m)).toBe(0);
    expect((await cases(m))[0]!.payload.why).toBe('money_in_flight');
  });

  it('nothing racing: closed, one account.closed row, sign-in refused afterwards', async () => {
    const m = await member();
    await perDiem(m);
    const r = await close(m);
    expect(r.body).toMatchObject({ state: 'closed' });
    expect((await userRow(m)).status).toBe('closed');
    expect(await closedRows(m)).toBe(1);
    expect(await caseCount(m)).toBe(0);
    const a1 = await app.services.passkeys.authenticate({ deviceId: 'iphone-1' });
    await expect(app.services.passkeys.authenticate({ deviceId: 'iphone-1', response: await m.device.authenticate(a1.options!) })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('the status is set inside a transaction that took `for update` on the member row (the update runs on the transaction)', async () => {
    const m = await member();
    await perDiem(m);
    rec.reset();
    expect(await recorded.services.closure.close(m.partyId, NOW)).toMatchObject({ state: 'closed' });
    const id = rec.closureTx();
    expect(id).toBeDefined();
    const mine = rec.events.filter((e) => e.tx === id).map((e) => e.sql);
    expect(mine.some((s) => /update identity\.user_account set status = 'closed'/.test(s))).toBe(true);
    expect(rec.events.some((e) => e.tx === undefined && /update identity\.user_account set status/.test(e.sql))).toBe(false);
  });

  it('already closed when the transaction starts: the closed view, one audit row, one revoke, and the erasure ran from settle()', async () => {
    const m = await member(erasing);
    await perDiem(m);
    const revoke = vi.spyOn(SocialTokenRevoker.prototype, 'revokeForClosure');
    bank.armOnRead(2, async () => {
      // Another call closed it first: status and its one audit row.
      await db.query(`update identity.user_account set status = 'closed' where party_id = $1`, [m.partyId]);
      await erasing.services.audit.record({ actorId: m.partyId, actorRole: 'member', action: 'account.closed', subject: m.partyId, reason: 'member closed the account (REQ-WAL-005)', payload: { refunds: [] } }, NOW);
    });
    expect(await erasing.services.closure.close(m.partyId, NOW)).toMatchObject({ state: 'closed' });
    expect(await closedRows(m)).toBe(1);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(await userRow(m)).toMatchObject({ status: 'closed', passkeys: 0 });
    expect((await userRow(m)).erased_at).not.toBeNull();
  });

  it('GET after a slow refund reaches the same transaction', async () => {
    const m = await member();
    await perDiem(m);
    await runLoad(app.services.loads, { payerPartyId: m.partyId, memberPartyId: m.partyId, method: 'card', amount: money(1_000n, 'USD'), paymentMethodId: 'pm_slowrefund' }, `load-${m.partyId}`, NOW);
    expect((await close(m)).body).toMatchObject({ state: 'refunding' });
    const refunds = await db.query<{ external_id: string }>(`select x.external_id from ops.external_ref x join ops.transfer t on t.id = x.entity_id where x.entity_type = 'refund' and t.from_party_id = $1`, [m.partyId]);
    for (const x of refunds.rows) host.simulators.funding.settleRefund(x.external_id);
    rec.reset();
    expect(await recorded.services.closure.status(m.partyId, NOW)).toMatchObject({ state: 'closed' });
    const id = rec.closureTx();
    expect(id).toBeDefined();
    expect(rec.events.some((e) => e.tx === id && /update identity\.user_account set status = 'closed'/.test(e.sql))).toBe(true);
    expect(await closedRows(m)).toBe(1);
  });

  it('source: closure.ts makes no port call between the `for update` and the commit', () => {
    const src = readFileSync(new URL('./closure.ts', import.meta.url), 'utf8');
    const from = src.indexOf('where party_id = $1 for update');
    const to = src.indexOf('// ---- after the commit');
    expect(from).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    const inside = src.slice(from, to).split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    expect(inside).not.toMatch(/\bport\.|this\.d\.port|perDiemGate\(|perDiemRead\(|perDiemBlockedView\(|setUserStatus|this\.d\.db\.|reopenableCase|this\.d\.audit|this\.d\.revoker|this\.d\.erasure|eraseIfOn\(/);
  });
});

describe('TST-WAL-012: the case is written after the commit, holding no lock', () => {
  /** The statements of the closure transaction, the position of its COMMIT among all events, and the position of the case insert. */
  function trace(): { id: number | undefined; commitAt: number; caseAt: number; inside: Ev[] } {
    const id = rec.closureTx();
    expect(id).toBeDefined();
    const commitAt = rec.events.findIndex((e) => e.tx === id && e.sql === 'COMMIT');
    const caseAt = rec.events.findIndex((e) => /insert into ops\.case/.test(e.sql) && e.tx !== id);
    return { id, commitAt, caseAt, inside: rec.events.filter((e) => e.tx === id) };
  }

  it.each([
    ['step 2: a late ref', async (m: Member, _e: { enrolmentId: string }): Promise<void> => void (await lateRef(m)), 'account_open'],
    ['step 3: unresolved per-diem money', async (m: Member, e: { enrolmentId: string }): Promise<void> => lateCredit(m, e.enrolmentId), 'money_in_flight'],
  ] as const)('%s: no case statement on the transaction, the insert runs on the pool after the commit, and a select inside finds no row', async (_n, race, why) => {
    const m = await member();
    const e = await perDiem(m);
    let seenInside = -1;
    rec.beforeCommit = async (raw) => {
      seenInside = (await raw.query(`select 1 from ops.case where dedupe_key = $1`, [perDiemClosureCaseKey(m.partyId)])).rows.length;
    };
    bank.armOnRead(2, () => race(m, e));
    rec.reset();
    expect(await recorded.services.closure.close(m.partyId, NOW)).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    const t = trace();
    expect(t.inside.some((x) => /ops\.case/.test(x.sql) && /insert|update/i.test(x.sql))).toBe(false);
    expect(t.commitAt).toBeGreaterThan(-1);
    expect(t.caseAt).toBeGreaterThan(t.commitAt);
    expect(rec.events[t.caseAt]!.tx).toBeUndefined();
    expect(seenInside).toBe(0);
    expect((await cases(m))[0]!.payload.why).toBe(why);
    expect((await userRow(m)).status).toBe('active');
  });
});

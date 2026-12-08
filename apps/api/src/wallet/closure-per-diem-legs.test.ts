// TST-WAL-011 (T-1333, REQ-WAL-011): closing a Zuz account also waits for per-diem money that is not proven ended in Zuz's own records: a move
// leg or allowance credit to or from one of the member's enrolments, or a stuck, resume-blocked or rail case on it. Over dispatch(app), PGlite and the
// MemberAccountSimulator; moves go through the real runPerDiemMove and allowances through creditPerDiem. Every per-diem account of the member
// reads `closed` at the bank before the POST, so only this card's check can block.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, Secret, uuidv7 } from '@zuz/domain';
import { fixedClock, MemberAccountError, MemberAccountSimulator, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type MemberAccountView, type MoveInput, type MoveResult } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { linkRef } from '../ops/external-ref.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PER_DIEM_CLOSURE_CASE, perDiemClosureCaseKey, unresolvedPerDiemMoney } from './closure.ts';
import { openCase } from '../ops/cases.ts';
import { TransferService } from '../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { creditNote, creditPerDiem, railCaseKey as creditRailCaseKey, STUCK_CASE as CREDIT_STUCK_CASE, stuckCaseKey as creditStuckCaseKey, type PerDiemCreditDeps } from './per-diem-credit.ts';
import { reopenableCase } from './load-cases.ts';
import { legKey, NOTE_PREFIX, runPerDiemMove, STUCK_CASE as MOVE_STUCK_CASE, stuckCaseKey as moveStuckCaseKey, type PerDiemMoveDeps } from './per-diem-move.ts';
import { RESUME_BLOCKED_CASE, resumeBlockedKey } from './per-diem-move-resume.ts';

const NOW = new Date('2026-12-08T09:00:00Z');
const PROVIDER = 'simulator';

/** The simulator with a switch for what `account` answers, and a count of its reads. */
class Bank extends MemberAccountSimulator {
  mode: 'ok' | 'down' | 'unknown' = 'ok';
  reads = 0;
  /** Runs before the bank sees a move with this key (to change the bank's side mid-workflow). */
  onMove: ((key: string) => void) | undefined;
  override async move(input: MoveInput, key: string): Promise<MoveResult> {
    this.onMove?.(key);
    return super.move(input, key);
  }
  override async account(ref: string): Promise<MemberAccountView> {
    this.reads += 1;
    if (this.mode === 'down') throw new MemberAccountError('PROVIDER_UNAVAILABLE', 'bank is down');
    if (this.mode === 'unknown') throw new MemberAccountError('UNKNOWN_ACCOUNT', 'unknown');
    return super.account(ref);
  }
}

let db: TestDatabase;
let host: SimulatorHost;
const bank = new Bank(fixedClock('2026-12-01T00:00:00Z'));
let app: App;
let institutionId: string;
let seq = 0;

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
const member = (a: App = app) => register(a, `+1212555${String(1000 + seq++)}`);

const close = (m: Member, a: App = app, key = `closure-${uuidv7()}`) => dispatch(a, { method: 'POST', url: '/v1/me/closure', headers: { authorization: `Bearer ${m.access}`, 'idempotency-key': key, 'x-step-up': m.stepUp }, rawBody: '', now: NOW });

async function enrol(m: Member): Promise<string> {
  const id = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [id, institutionId, m.partyId]);
  return id;
}
/** An enrolment whose per-diem account is open at the simulated bank (funded when `cents` is given) and stored as T-1162 stores it. */
async function perDiem(m: Member, o: { cents?: bigint; status?: 'open' | 'frozen' | 'closed'; provider?: string; ref?: string } = {}): Promise<{ enrolmentId: string; ref: string }> {
  const enrolmentId = await enrol(m);
  seq += 1;
  const opened = await bank.openAccount({ subjectId: enrolmentId, homeRef: 'h:chap1', owner: { firstName: 'Noa', lastName: 'Example', email: `noa${seq}@example.test`, mobile: `+97250125${String(1000 + seq)}` } }, `open-${enrolmentId}`);
  if (!('accountRef' in opened)) throw new Error('owner rejected');
  if (o.cents) bank.credit(opened.accountRef, money(o.cents, 'USD'));
  if (o.status && o.status !== 'open') bank.setStatus(opened.accountRef, o.status);
  const ref = o.ref ?? opened.accountRef;
  await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolmentId, provider: o.provider ?? PROVIDER, externalId: ref });
  return { enrolmentId, ref };
}

const userStatus = async (m: Member) => (await app.services.identity.findUser(m.partyId))!.status;
const closedRows = async (m: Member) => (await db.query<{ n: number }>(`select count(*)::int as n from audit.entry where action = 'account.closed' and subject = $1`, [m.partyId])).rows[0]!.n;
const cases = async (m: Member) => (await db.query<{ status: string; severity: string; payload: Record<string, unknown> }>(`select status::text, severity::text, payload from ops.case where kind = $1 and dedupe_key = $2`, [PER_DIEM_CLOSURE_CASE, perDiemClosureCaseKey(m.partyId)])).rows;

function build(h: SimulatorHost, flags: Record<string, boolean> = { 'wallet.enabled': true }, extra: object = {}): App {
  return createApp({ db, registry: h.registry, market: 'US', signingKey: signing, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, flags), pii, identity: new PostgresIdentityRepository(db, pii), ...extra });
}
let signing: Awaited<ReturnType<typeof generateSigningKey>>;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

beforeAll(async () => {
  db = await createTestDatabase();
  signing = await generateSigningKey();
  host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  host.registry.register('member-account', PROVIDER, () => bank);
  host.registry.bind({ capability: 'member-account', market: 'US', provider: PROVIDER, mode: 'sandbox' });
  app = build(host);
  institutionId = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
}, 60_000);
afterAll(async () => db.close());

const HOME = 'h:chap1';
const HASH = '0123456789abcdef';
const usd = (minor: bigint) => money(minor, 'USD');
const transfers = () => new TransferService(db);
const moveDeps = (): PerDiemMoveDeps => ({ db, flags: new StaticFlags(undefined, { 'p2p.enabled': true, 'wallet.perDiem': true }), transfers: transfers(), port: bank, provider: PROVIDER, homeOf: async () => HOME });
const creditDeps = (): PerDiemCreditDeps => ({ db, flags: new StaticFlags(undefined, { 'wallet.perDiem': true }), transfers: transfers(), port: bank, provider: PROVIDER, homeOf: async () => HOME });
const closeAt = (...refs: string[]) => refs.forEach((r) => bank.setStatus(r, 'closed'));

interface Pair {
  s: Member;
  r: Member;
  se: string;
  re: string;
  sref: string;
  rref: string;
}
/** A sender with USD 100.00 and a recipient, each with a per-diem account (open until the test closes it). */
async function pair(funds = 10_000n): Promise<Pair> {
  const s = await member();
  const r = await member();
  const sp = await perDiem(s, { cents: funds });
  const rp = await perDiem(r);
  return { s, r, se: sp.enrolmentId, re: rp.enrolmentId, sref: sp.ref, rref: rp.ref };
}
let wfSeq = 0;
const wfId = () => `wf-t1333-${++wfSeq}-${uuidv7(NOW)}`;
const move = (p: Pair, wf: string, minor = 2_500n) => runPerDiemMove(moveDeps(), { workflowId: wf, senderEnrolmentId: p.se, recipientEnrolmentId: p.re, amount: usd(minor) }, NOW);
const stateOf = async (key: string) => (await db.query<{ state: string }>(`select state::text from ops.transfer where idempotency_key = $1`, [key])).rows[0]?.state;
const setCase = (key: string, status: string) => db.query(`update ops.case set status = $2, resolved_at = case when $2 in ('resolved', 'dismissed') then now() end where dedupe_key = $1`, [key, status]);
const caseStatus = async (key: string) => (await db.query<{ status: string }>(`select status::text from ops.case where dedupe_key = $1`, [key])).rows[0]?.status;
const blockedWhy = async (m: Member) => (await cases(m))[0]?.payload['why'];
const isBlocked = async (m: Member, a: App = app) => ((await close(m, a)).body as { state: string; blockedReason?: string });

describe('TST-WAL-011: unresolved per-diem money blocks the closure', () => {
  it('a move whose undo is pending at the bank blocks with money_in_flight; once the undo settles, the next POST closes', async () => {
    const p = await pair();
    const wf = wfId();
    bank.setStatus(p.rref, 'frozen'); // the recipient's leg is rejected
    bank.pendingPayment(legKey(wf, 'undo'));
    expect((await move(p, wf)).status).toBe('pending');
    expect(await stateOf(legKey(wf, 'out'))).toBe('settled');
    expect(await stateOf(legKey(wf, 'in'))).toBe('failed');
    expect(await stateOf(legKey(wf, 'undo'))).toBe('submitted');
    closeAt(p.sref, p.rref);
    expect(await isBlocked(p.s)).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect(await blockedWhy(p.s)).toBe('money_in_flight');
    expect(await userStatus(p.s)).toBe('active');
    expect((await move(p, wf)).status).toBe('failed'); // the replay reads the pending undo to settled: the sender is whole
    expect(await stateOf(legKey(wf, 'undo'))).toBe('settled');
    expect(await isBlocked(p.s)).toMatchObject({ state: 'closed' });
    expect(await closedRows(p.s)).toBe(1);
  });

  it('a rejected undo is held with its stuck case: blocked; staff resolving the case does not lift it (option b)', async () => {
    const p = await pair();
    const wf = wfId();
    bank.setStatus(p.rref, 'frozen');
    bank.onMove = (key) => {
      if (key === legKey(wf, 'undo')) bank.setStatus(p.sref, 'frozen');
    };
    try {
      expect((await move(p, wf)).status).toBe('stuck');
    } finally {
      bank.onMove = undefined;
    }
    expect(await stateOf(legKey(wf, 'undo'))).toBe('pending_hold');
    expect(await caseStatus(moveStuckCaseKey(wf))).toBe('open');
    closeAt(p.sref, p.rref);
    expect(await isBlocked(p.s)).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    await setCase(moveStuckCaseKey(wf), 'resolved');
    expect(await isBlocked(p.s)).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect(await userStatus(p.s)).toBe('active');
    expect((await cases(p.s)).map((c) => c.status)).toEqual(['open']);
  });

  it('a move whose out leg the bank rejected does not block', async () => {
    const p = await pair(100n); // USD 1.00 cannot cover USD 25.00
    const wf = wfId();
    await expect(move(p, wf)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect(await stateOf(legKey(wf, 'out'))).toBe('failed');
    expect(await stateOf(legKey(wf, 'in'))).toBeUndefined();
    closeAt(p.sref, p.rref);
    expect(await isBlocked(p.s)).toMatchObject({ state: 'closed' });
  });

  it('an ended move with a resume-blocked case still investigating blocks; resolved, it closes', async () => {
    const p = await pair();
    const wf = wfId();
    expect((await move(p, wf)).status).toBe('settled');
    const out = (await db.query<{ id: string }>(`select id from ops.transfer where idempotency_key = $1`, [legKey(wf, 'out')])).rows[0]!.id;
    const key = resumeBlockedKey(wf, out);
    await reopenableCase(db, { kind: RESUME_BLOCKED_CASE, dedupeKey: key, severity: 'high', payload: { workflowId: wf, why: 'test' }, now: NOW });
    await setCase(key, 'investigating');
    closeAt(p.sref, p.rref);
    expect(await isBlocked(p.s)).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    await setCase(key, 'resolved');
    expect(await isBlocked(p.s)).toMatchObject({ state: 'closed' });
  });

  it('the recipient: in submitted blocks; in settled does not', async () => {
    const p = await pair();
    const wf = wfId();
    bank.pendingPayment(legKey(wf, 'in'));
    expect((await move(p, wf)).status).toBe('pending');
    closeAt(p.sref, p.rref);
    expect(await isBlocked(p.r)).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect(await blockedWhy(p.r)).toBe('money_in_flight');
    expect((await move(p, wf)).status).toBe('settled');
    expect(await isBlocked(p.r)).toMatchObject({ state: 'closed' });
  });

  it('an out leg still submitted with no sibling blocks', async () => {
    const p = await pair();
    const wf = wfId();
    bank.pendingPayment(legKey(wf, 'out'));
    expect((await move(p, wf)).status).toBe('pending');
    expect(await stateOf(legKey(wf, 'in'))).toBeUndefined();
    closeAt(p.sref, p.rref);
    expect(await isBlocked(p.s)).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
  });

  it('a foreign settled row under {id}:in (a two-party send) does not finish the move', async () => {
    const p = await pair();
    const wf = wfId();
    const note = `${NOTE_PREFIX}${p.se}:${p.re}:h=${HASH}`;
    const t = transfers();
    const out = await t.create({ idempotencyKey: legKey(wf, 'out'), kind: 'p2p', fromPartyId: p.s.partyId, amount: usd(2_500n), note }, NOW);
    await t.apply(out.id, 'submit', NOW);
    await t.apply(out.id, 'settle', NOW);
    const foreign = await t.create({ idempotencyKey: legKey(wf, 'in'), kind: 'p2p', fromPartyId: p.s.partyId, toPartyId: p.r.partyId, amount: usd(2_500n), note }, NOW);
    await t.apply(foreign.id, 'submit', NOW);
    await t.apply(foreign.id, 'settle', NOW);
    expect(await unresolvedPerDiemMoney(db, p.s.partyId, [p.se])).toBe(true);
    closeAt(p.sref, p.rref);
    expect(await isBlocked(p.s)).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
  });

  it('a settled undo ends the move with no case; the same legs, the undo cancelled, block', async () => {
    const p = await pair();
    const wf = wfId();
    bank.setStatus(p.rref, 'frozen');
    expect((await move(p, wf)).status).toBe('failed');
    expect(await unresolvedPerDiemMoney(db, p.s.partyId, [p.se])).toBe(false);
    await db.query(`update ops.transfer set state = 'cancelled' where idempotency_key = $1`, [legKey(wf, 'undo')]);
    expect(await unresolvedPerDiemMoney(db, p.s.partyId, [p.se])).toBe(true);
  });
});

describe('TST-WAL-011: allowance credits', () => {
  async function credited(minor = 2_500n) {
    const m = await member();
    const e = await perDiem(m);
    bank.fundHome(HOME, usd(10_000n));
    const key = `allowance:t1333:${uuidv7(NOW)}:${m.partyId}`;
    return { m, e, key, input: { key, enrolmentId: e.enrolmentId, amount: usd(minor) } };
  }
  const idOf = async (key: string) => (await db.query<{ id: string }>(`select id from ops.transfer where idempotency_key = $1`, [key])).rows[0]!.id;

  it('a credit submitted at the bank blocks; once creditPerDiem settles it, the next POST closes', async () => {
    const c = await credited();
    bank.pendingPayment(c.key);
    expect((await creditPerDiem(creditDeps(), c.input, NOW)).status).toBe('pending');
    closeAt(c.e.ref);
    expect(await isBlocked(c.m)).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect(await blockedWhy(c.m)).toBe('money_in_flight');
    expect((await creditPerDiem(creditDeps(), c.input, NOW)).status).toBe('settled');
    expect(await isBlocked(c.m)).toMatchObject({ state: 'closed' });
  });

  it('a credit the bank rejected (failed) does not block', async () => {
    const m = await member();
    const e = await perDiem(m);
    const key = `allowance:t1333:${uuidv7(NOW)}:${m.partyId}`;
    bank.fundHome(HOME, usd(10_000n));
    bank.setStatus(e.ref, 'frozen'); // the bank rejects the credit
    const r = await creditPerDiem(creditDeps(), { key, enrolmentId: e.enrolmentId, amount: usd(2_500n) }, NOW);
    expect(r).toMatchObject({ status: 'rejected' });
    expect(await stateOf(key)).toBe('failed');
    closeAt(e.ref);
    expect(await isBlocked(m)).toMatchObject({ state: 'closed' });
  });

  it('a credit moved to pending_hold, and one cancelled, each block', async () => {
    const a = await credited();
    bank.pendingPayment(a.key);
    await creditPerDiem(creditDeps(), a.input, NOW);
    await transfers().apply(await idOf(a.key), 'hold', NOW);
    closeAt(a.e.ref);
    expect(await stateOf(a.key)).toBe('pending_hold');
    expect(await isBlocked(a.m)).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    const b = await credited();
    bank.pendingPayment(b.key);
    await creditPerDiem(creditDeps(), b.input, NOW);
    await transfers().apply(await idOf(b.key), 'hold', NOW);
    await transfers().apply(await idOf(b.key), 'cancel', NOW);
    closeAt(b.e.ref);
    expect(await stateOf(b.key)).toBe('cancelled');
    expect(await isBlocked(b.m)).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
  });

  it('a settled credit with its credit-stuck case open blocks; a move-stuck case under the same raw key does not, and vice versa', async () => {
    const c = await credited();
    expect((await creditPerDiem(creditDeps(), c.input, NOW)).status).toBe('settled');
    closeAt(c.e.ref);
    // A move-module case under the credit's raw key string: not this credit's case.
    await openCase(db, { kind: MOVE_STUCK_CASE, dedupeKey: moveStuckCaseKey(c.key), severity: 'high', payload: {}, now: NOW });
    expect(await isBlocked(c.m)).toMatchObject({ state: 'closed' });
    // A fresh member whose credit has the credit-module case.
    const d = await credited();
    await creditPerDiem(creditDeps(), d.input, NOW);
    closeAt(d.e.ref);
    await openCase(db, { kind: CREDIT_STUCK_CASE, dedupeKey: creditStuckCaseKey(d.key), severity: 'high', payload: {}, now: NOW });
    expect(await isBlocked(d.m)).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    await setCase(creditStuckCaseKey(d.key), 'resolved');
    expect(await isBlocked(d.m)).toMatchObject({ state: 'closed' });
    // The reverse: a settled move whose workflow id equals a raw key that has only a credit-module case.
    const p = await pair();
    const wf = wfId();
    expect((await move(p, wf)).status).toBe('settled');
    await openCase(db, { kind: CREDIT_STUCK_CASE, dedupeKey: creditStuckCaseKey(wf), severity: 'high', payload: {}, now: NOW });
    expect(await unresolvedPerDiemMoney(db, p.s.partyId, [p.se])).toBe(false);
    await openCase(db, { kind: MOVE_STUCK_CASE, dedupeKey: moveStuckCaseKey(wf), severity: 'high', payload: {}, now: NOW });
    expect(await unresolvedPerDiemMoney(db, p.s.partyId, [p.se])).toBe(true);
  });

  it('a ledger allowance under the key a per-diem credit then used: the real rail-conflict case blocks while open, and not once resolved', async () => {
    const c = await credited();
    const t = transfers();
    const ledger = await t.create({ idempotencyKey: c.key, kind: 'allowance', toPartyId: c.m.partyId, amount: usd(2_500n), note: 'allowance run' }, NOW);
    await t.apply(ledger.id, 'submit', NOW);
    await expect(creditPerDiem(creditDeps(), c.input, NOW)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await caseStatus(creditRailCaseKey(c.key))).toBe('open');
    closeAt(c.e.ref);
    expect(await isBlocked(c.m)).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    await setCase(creditRailCaseKey(c.key), 'resolved');
    expect(await isBlocked(c.m)).toMatchObject({ state: 'closed' });
  });

  it('a move whose out leg was reversed by staff after in settled blocks', async () => {
    const p = await pair();
    const wf = wfId();
    expect((await move(p, wf)).status).toBe('settled');
    expect(await unresolvedPerDiemMoney(db, p.s.partyId, [p.se])).toBe(false);
    const outId = (await db.query<{ id: string }>(`select id from ops.transfer where idempotency_key = $1`, [legKey(wf, 'out')])).rows[0]!.id;
    await transfers().apply(outId, 'reverse', NOW);
    expect(await stateOf(legKey(wf, 'out'))).toBe('reversed');
    closeAt(p.sref, p.rref);
    expect(await isBlocked(p.s)).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect(await isBlocked(p.r)).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
  });
});

describe('TST-WAL-011: what does not count, and the order of the checks', () => {
  it("another member's unfinished move does not block this member", async () => {
    const p = await pair();
    const wf = wfId();
    bank.pendingPayment(legKey(wf, 'out'));
    await move(p, wf);
    const other = await member();
    const e = await perDiem(other);
    closeAt(e.ref);
    expect(await isBlocked(other)).toMatchObject({ state: 'closed' });
    expect(await unresolvedPerDiemMoney(db, p.s.partyId, [p.se])).toBe(true);
  });

  it('a two-party ledger send from the member whose note starts like a move does not block', async () => {
    const m = await member();
    const peer = await member();
    const e = await perDiem(m);
    const t = transfers();
    const send = await t.create({ idempotencyKey: `ledger-send-${uuidv7(NOW)}`, kind: 'p2p', fromPartyId: m.partyId, toPartyId: peer.partyId, amount: usd(500n), note: `${NOTE_PREFIX}${e.enrolmentId}:${uuidv7(NOW)}:h=${HASH}` }, NOW);
    await t.apply(send.id, 'submit', NOW);
    expect(await unresolvedPerDiemMoney(db, m.partyId, [e.enrolmentId])).toBe(false);
    closeAt(e.ref);
    expect(await isBlocked(m)).toMatchObject({ state: 'closed' });
  });

  it('a credit note naming the member through a note that is not a per-diem credit does not block', async () => {
    const m = await member();
    const e = await perDiem(m);
    const t = transfers();
    const x = await t.create({ idempotencyKey: `plain-allowance-${uuidv7(NOW)}`, kind: 'allowance', toPartyId: m.partyId, amount: usd(500n), note: creditNote(e.enrolmentId, HOME).replace(/^[a-z0-9]+:/, 'x:') }, NOW);
    await t.apply(x.id, 'submit', NOW);
    expect(await unresolvedPerDiemMoney(db, m.partyId, [e.enrolmentId])).toBe(false);
  });

  it("the check reads Zuz's rows before the bank: with the port down and a leg in flight the answer is blocked, and the case is written", async () => {
    const p = await pair();
    const wf = wfId();
    bank.pendingPayment(legKey(wf, 'out'));
    await move(p, wf);
    bank.mode = 'down';
    try {
      const r = await close(p.s);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    } finally {
      bank.mode = 'ok';
    }
    expect(await blockedWhy(p.s)).toBe('money_in_flight');
  });

  it('a member with no enrolment: no per-diem money query is made', async () => {
    const seen: string[] = [];
    const spy = { query: (t: string, p?: readonly unknown[]) => (seen.push(t), db.query(t, p)), transaction: db.transaction.bind(db) } as unknown as TestDatabase;
    const spied = createApp({ db: spy, registry: host.registry, market: 'US', signingKey: signing, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true }), pii, identity: new PostgresIdentityRepository(spy, pii) });
    const m = await member(spied);
    seen.length = 0;
    expect((await close(m, spied)).body).toMatchObject({ state: 'closed' });
    expect(seen.filter((q) => q.includes('from ops.transfer o'))).toEqual([]);
    expect(await unresolvedPerDiemMoney(spy, m.partyId, [])).toBe(false);
    expect(seen.filter((q) => q.includes('from ops.transfer o'))).toEqual([]);
  });
});

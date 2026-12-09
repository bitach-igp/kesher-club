// TST-WAL-005, TST-WAL-012 (T-1345): the closure re-reads the member's purse balances inside its locked transaction (`for share` on the
// `ops.account_balance` rows, after `identity.user_account ... for update`) and does not close on any non-zero balance. PGlite runs one
// transaction at a time, so the interleaving is made by the Bank.armOnRead hook: the member has one per-diem enrolment whose account is closed
// at the simulated bank, so the gate's `account` read is the last thing settle() does before its transaction, and the hook settles a load there.
// The real two-connection wait (a posting holding the balance row, the closure waiting on `for share`) is T-1353's probe (d).
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { money, Secret, uuidv7 } from '@zuz/domain';
import { fixedClock, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { linkRef } from '../ops/external-ref.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PER_DIEM_CLOSURE_CASE, perDiemClosureCaseKey } from './closure.ts';
import { runLoad } from './loads.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { Bank, Recorder } from './test-closure-recorder.ts';

const NOW = new Date('2026-12-09T09:00:00Z');
const PROVIDER = 'simulator';
const HOME = 'h:chap1';

let db: TestDatabase;
let host: SimulatorHost;
const bank = new Bank(fixedClock('2026-12-01T00:00:00Z'));
let app: App;
let recorded: App;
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
const member = () => register(app, `+1212555${String(4000 + seq++)}`);

const close = (m: Member) => dispatch(app, { method: 'POST', url: '/v1/me/closure', headers: { authorization: `Bearer ${m.access}`, 'idempotency-key': `closure-${uuidv7()}`, 'x-step-up': m.stepUp }, rawBody: '', now: NOW });

/** One enrolment whose per-diem account is CLOSED at the simulated bank: the gate's `account` read is the last thing before the transaction. */
async function perDiem(m: Member): Promise<void> {
  const enrolmentId = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolmentId, institutionId, m.partyId]);
  seq += 1;
  const opened = await bank.openAccount({ subjectId: enrolmentId, homeRef: HOME, owner: { firstName: 'Noa', lastName: 'Example', email: `bal${seq}@example.test`, mobile: `+97250127${String(1000 + seq)}` } }, `open-${enrolmentId}`);
  if (!('accountRef' in opened)) throw new Error('owner rejected');
  bank.setStatus(opened.accountRef, 'closed');
  await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolmentId, provider: PROVIDER, externalId: opened.accountRef });
}
/** What the racing writer does: a load settled through the workflow body, as the webhook or runLoad would. */
const load = (a: App, m: Member, minor: bigint, method: 'card' | 'ach', pm: string) =>
  runLoad(a.services.loads, { payerPartyId: m.partyId, memberPartyId: m.partyId, method, amount: money(minor, 'USD'), paymentMethodId: pm }, `load-${m.partyId}-${pm}`, NOW);

const userStatus = async (m: Member) => (await db.query<{ status: string }>(`select status::text as status from identity.user_account where party_id = $1`, [m.partyId])).rows[0]!.status;
const closedRows = async (m: Member) => (await db.query<{ n: number }>(`select count(*)::int as n from audit.entry where action = 'account.closed' and subject = $1`, [m.partyId])).rows[0]!.n;
const caseCount = async (m: Member) => (await db.query(`select 1 from ops.case where kind = $1 and dedupe_key = $2`, [PER_DIEM_CLOSURE_CASE, perDiemClosureCaseKey(m.partyId)])).rows.length;

function build(extra: object = {}, flags: Record<string, boolean> = { 'wallet.enabled': true, 'funding.ach': true }): App {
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
  institutionId = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
}, 60_000);
afterAll(async () => db.close());
afterEach(() => rec.reset());

describe('TST-WAL-005, TST-WAL-012: a load that settles between the purse read and the lock', () => {
  it('a card load settled during the bank read: the open view with the amount, user active, nothing written; the next press refunds and closes', async () => {
    const m = await member();
    await perDiem(m);
    bank.armOnRead(2, async () => void (await load(app, m, 1_500n, 'card', 'pm_ok')));
    const r = await close(m);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ state: 'open', balances: [{ currency: 'USD', available: { minor: '1500', currency: 'USD' }, holds: { minor: '0' } }, { currency: 'ILS' }] });
    expect(await userStatus(m)).toBe('active');
    expect(await closedRows(m)).toBe(0);
    expect(await caseCount(m)).toBe(0);

    const again = await close(m);
    expect(again.body).toMatchObject({ state: 'closed', refunds: [{ amount: { minor: '1500', currency: 'USD' }, state: 'settled' }] });
    expect(await userStatus(m)).toBe('closed');
    expect(await closedRows(m)).toBe(1);
  });

  it('an ACH-held load landing in pending during the bank read: HOLDS_OUTSTANDING, user active, nothing written', async () => {
    const m = await member();
    await perDiem(m);
    bank.armOnRead(2, async () => void (await load(app, m, 2_000n, 'ach', 'pm_bank_ok')));
    const r = await close(m);
    expect(r.body).toMatchObject({ state: 'blocked', blockedReason: 'HOLDS_OUTSTANDING', balances: [{ currency: 'USD', holds: { minor: '2000' } }, { currency: 'ILS' }] });
    expect(await userStatus(m)).toBe('active');
    expect(await closedRows(m)).toBe(0);
    expect(await caseCount(m)).toBe(0);
  });

  it('nothing racing: closed, one account.closed row, no case', async () => {
    const m = await member();
    await perDiem(m);
    expect((await close(m)).body).toMatchObject({ state: 'closed' });
    expect(await userStatus(m)).toBe('closed');
    expect(await closedRows(m)).toBe(1);
    expect(await caseCount(m)).toBe(0);
  });
});

describe('TST-WAL-012: the order of the closure transaction', () => {
  it('the `for share` on ops.account_balance runs after the user-row `for update` and before the status update, between two balance reads; no case, no port call inside', async () => {
    const m = await member();
    await perDiem(m);
    rec.reset();
    const reads = bank.reads;
    expect(await recorded.services.closure.close(m.partyId, NOW)).toMatchObject({ state: 'closed' });
    const id = rec.closureTx();
    expect(id).toBeDefined();
    const mine = rec.events.filter((e) => e.tx === id).map((e) => e.sql);
    const at = (re: RegExp, from = 0) => mine.findIndex((s, i) => i >= from && re.test(s));
    const forUpdate = at(/identity\.user_account[\s\S]*for update/i);
    const firstRead = at(/ledger\.account a left join ops\.account_balance/);
    const share = at(/ops\.account_balance[\s\S]*for share/i);
    const reread = at(/ledger\.account a left join ops\.account_balance/, share);
    const update = at(/update identity\.user_account set status = 'closed'/);
    expect(forUpdate).toBeGreaterThan(-1);
    expect(firstRead).toBeGreaterThan(forUpdate);
    expect(share).toBeGreaterThan(firstRead);
    expect(reread).toBeGreaterThan(share);
    expect(update).toBeGreaterThan(reread);
    expect(mine.some((s) => /ops\.case/.test(s))).toBe(false);
    // The bank was read before the transaction only (one read in the gate of settle(), one in close()): none after the lock.
    expect(bank.reads - reads).toBe(2);
  });

  it('source: the ledger core never takes identity.user_account, and the closure comment names ops.account_balance in its lock order', () => {
    const post = readFileSync(new URL('../ledger/post.ts', import.meta.url), 'utf8');
    expect(post).not.toMatch(/identity\.user_account/);
    const src = readFileSync(new URL('./closure.ts', import.meta.url), 'utf8');
    const lockOrder = src.slice(src.indexOf('Lock order'), src.indexOf('private async settle('));
    expect(lockOrder).toMatch(/ops\.account_balance/);
    expect(lockOrder).toMatch(/nothing after them/);
  });
});

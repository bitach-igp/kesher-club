// A vendor `failed` read on a load already refused MEMBER_CLOSED (T-1399, REQ-WAL-005, REQ-WAL-002). TST-WAL-005, TST-WAL-002: a return reported after the
// refusal opens `load_member_closed_returned` (critical when our refund is settled or submitted, high otherwise) and moves no money. Crowded reports our
// OWN refund as `failed` `REFUNDED`: while our refund is submitted or settled that read opens nothing and settles nothing (T-1352's poll settles it).
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, Secret } from '@zuz/domain';
import { FundingSimulator, fixedClock, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createPiiCipher } from '../crypto/pii.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { LoadService, settleKey, type LoadInput } from './loads.ts';
import type { Transfer } from '../transfers/service.ts';
import { applyClosedRefund, closedRefundKey, closedReturnedCaseKey, openClosedLateReturnCase, openClosedReturnedCase } from './load-closed.ts';
import { MEMBER_CLOSED } from './member-closed.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
const NOW = new Date('2026-11-02T09:00:00Z');
let seq = 0;

async function register(phone: string): Promise<string> {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `dev-${phone}`, deviceName: 'Dana' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `dev-${phone}`, deviceName: 'Dana', response: await device.register(r1.options!) });
  return (await s.tokens.verifyAccess(r2.tokens!.accessToken)).partyId;
}

const hook = (w: { headers: Record<string, string>; rawBody: string }) => dispatch(app, { method: 'POST', url: '/v1/hooks/funding', headers: w.headers, rawBody: w.rawBody, now: NOW });
const count = async (sql: string, args: unknown[]) => (await db.query<{ n: number }>(sql, args)).rows[0]!.n;
const journals = (key: string) => count(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [key]);
const cases = async (kind: string) => (await db.query<{ status: string; severity: string; dedupe_key: string; payload: Record<string, unknown> }>(`select status, severity, dedupe_key, payload from ops.case where kind = $1 order by opened_at`, [kind])).rows;
/** What the transfers' journals leave in `suspense`: the amount still unbooked back. */
const suspenseNet = async (...transferIds: string[]) => BigInt((await db.query<{ s: string | null }>(`select coalesce(sum(p.amount_minor), 0)::text as s from ledger.journal j join ledger.posting p on p.journal_id = j.id join ledger.account a on a.id = p.account_id where a.type::text = 'suspense' and j.transfer_id = any($1::uuid[])`, [transferIds])).rows[0]!.s ?? '0');
const partnerNet = async (...transferIds: string[]) => BigInt((await db.query<{ s: string | null }>(`select coalesce(sum(p.amount_minor), 0)::text as s from ledger.journal j join ledger.posting p on p.journal_id = j.id join ledger.account a on a.id = p.account_id where a.type::text = 'partner_settlement' and j.transfer_id = any($1::uuid[])`, [transferIds])).rows[0]!.s ?? '0');

interface Pulled {
  transfer: Awaited<ReturnType<LoadService['begin']>>;
  key: string;
  vendorLoadId: string;
}

/** A load as `runLoad` leaves it when the vendor's answer has not been applied yet: pulled, linked, `submitted`. The vendor answer arrives later. */
async function pulled(svc: LoadService, partyId: string, o: { minor?: bigint; pm?: string; method?: 'card' | 'ach' } = {}): Promise<Pulled> {
  seq += 1;
  const key = `closed-load-${seq}-${partyId.slice(-6)}`;
  const input: LoadInput = { payerPartyId: partyId, memberPartyId: partyId, method: o.method ?? 'card', amount: money(o.minor ?? 5_000n, 'USD'), paymentMethodId: o.pm ?? 'pm_ok' };
  const begun = await svc.begin(input, key, NOW);
  const transfer = await svc.submit(begun, NOW);
  const vendor = await svc.pull(input, key);
  await svc.link(transfer, vendor);
  return { transfer, key, vendorLoadId: vendor.loadId };
}

const mainPii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  app = createApp({ db, registry: host.registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'funding.ach': true }), pii: mainPii, identity: new PostgresIdentityRepository(db, mainPii) });
}, 60_000);
afterAll(async () => db.close());
afterEach(() => {
  vi.restoreAllMocks();
});

/** A member who closes (through the closure) while a card load for them is pulled and not yet applied. */
async function closedWithPulled(phone: string, o: { minor?: bigint; pm?: string } = {}) {
  const partyId = await register(phone);
  const p = await pulled(app.services.loads, partyId, o);
  expect((await app.services.closure.close(partyId, NOW)).state).toBe('closed');
  return { partyId, ...p };
}

const lateCases = async (loadId: string) => (await cases('load_member_closed_returned')).filter((c) => c.dedupe_key === `load-member-closed-returned:${loadId}`);
/** Every journal on the given transfers: a late return posts none. */
const journalsOn = (...transferIds: string[]) => count(`select count(*)::int as n from ledger.journal where transfer_id = any($1::uuid[])`, [transferIds]);
const hookFailed = (vendorLoadId: string) => hook(host.simulators.funding.webhookFor(vendorLoadId, 'failed'));

/** The vendor's `getLoad` answers `failed` with a code, as `loads.test.ts` stubs `REFUNDED` and `CANCELLED`; the amount is the load's own. */
function failedRead(sim: FundingSimulator, code: string): void {
  const real = sim.getLoad.bind(sim);
  vi.spyOn(sim, 'getLoad').mockImplementation(async (id: string) => ({ ...(await real(id)), status: 'failed', failureCode: code }));
}

/** A member who closed, whose load is refused and refunded on the first read: the load is `failed` MEMBER_CLOSED. */
async function refused(phone: string, pm: string) {
  const m = await closedWithPulled(phone, { pm });
  await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
  const load = (await app.services.transfers.get(m.transfer.id))!;
  expect(load).toMatchObject({ state: 'failed', failureCode: MEMBER_CLOSED });
  const rt = (await app.services.transfers.byKey(closedRefundKey(m.transfer.id)))!;
  return { ...m, rt };
}

describe('TST-WAL-005, TST-WAL-002: a vendor return reported after a MEMBER_CLOSED refusal', () => {
  it('L1 the refund settled, then a failed webhook with no code: one critical case, nothing posted, the load unchanged', async () => {
    const m = await refused('+12125550901', 'pm_ok');
    expect(m.rt.state).toBe('settled');
    const before = await journalsOn(m.transfer.id, m.rt.id);
    expect(await suspenseNet(m.transfer.id, m.rt.id)).toBe(0n);

    expect((await hookFailed(m.vendorLoadId)).status).toBe(200);
    const cs = await lateCases(m.transfer.id);
    expect(cs).toHaveLength(1);
    // The webhook simulator sends no failure code, so the code falls back to the same `VENDOR_FAILED` a plain `failed` read stores (`applyVendorState`).
    expect(cs[0]).toMatchObject({
      status: 'open', severity: 'critical',
      payload: { transferId: m.transfer.id, partyId: m.partyId, refundTransferId: m.rt.id, refundState: 'settled', failureCode: 'VENDOR_FAILED', stage: 'after_refusal' },
    });
    expect(await journalsOn(m.transfer.id, m.rt.id)).toBe(before);
    expect(await suspenseNet(m.transfer.id, m.rt.id)).toBe(0n);
    expect(await partnerNet(m.transfer.id, m.rt.id)).toBe(0n);
    expect(await app.services.transfers.get(m.transfer.id)).toMatchObject({ state: 'failed', failureCode: MEMBER_CLOSED });
    expect((await app.services.transfers.byKey(closedRefundKey(m.transfer.id)))!.state).toBe('settled');

    // The same webhook again, and the batch re-read, leave one case.
    expect((await hookFailed(m.vendorLoadId)).status).toBe(200);
    failedRead(host.simulators.funding, 'RETURNED');
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    expect(await lateCases(m.transfer.id)).toHaveLength(1);
    expect(await journalsOn(m.transfer.id, m.rt.id)).toBe(before);
  });

  it('L2 failed RETURNED read through applyVendorLoad with the refund settled: a critical case with the code', async () => {
    const m = await refused('+12125550902', 'pm_ok');
    failedRead(host.simulators.funding, 'RETURNED');
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    const cs = await lateCases(m.transfer.id);
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({ severity: 'critical', payload: { failureCode: 'RETURNED', refundState: 'settled', refundTransferId: m.rt.id, stage: 'after_refusal' } });
  });

  it('L2b a submitted refund is critical too', async () => {
    const m = await refused('+12125550903', 'pm_slowrefund');
    expect(m.rt.state).toBe('submitted');
    failedRead(host.simulators.funding, 'RETURNED');
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    expect(await lateCases(m.transfer.id)).toMatchObject([{ severity: 'critical', payload: { refundState: 'submitted', failureCode: 'RETURNED' } }]);
  });

  it('L3 (pin) Crowded reports our own settled refund as failed REFUNDED: no case, nothing posted', async () => {
    const m = await refused('+12125550904', 'pm_ok');
    const before = await journalsOn(m.transfer.id, m.rt.id);
    failedRead(host.simulators.funding, 'REFUNDED');
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    expect(await lateCases(m.transfer.id)).toHaveLength(0);
    expect(await journalsOn(m.transfer.id, m.rt.id)).toBe(before);
    expect(await app.services.transfers.get(m.transfer.id)).toMatchObject({ state: 'failed', failureCode: MEMBER_CLOSED });
  });

  it('L3b (pin) REFUNDED while our refund is still submitted: no case, the read does not settle it, the next poll does with one release journal', async () => {
    const m = await refused('+12125550905', 'pm_slowrefund');
    expect(m.rt.state).toBe('submitted');
    failedRead(host.simulators.funding, 'REFUNDED');
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    expect(await lateCases(m.transfer.id)).toHaveLength(0);
    expect((await app.services.transfers.byKey(closedRefundKey(m.transfer.id)))!.state).toBe('submitted');
    expect(await journals(settleKey(closedRefundKey(m.transfer.id)))).toBe(0);

    vi.restoreAllMocks();
    const refundId = (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'refund' and entity_id = $1`, [m.rt.id])).rows[0]!.external_id;
    host.simulators.funding.settleRefund(refundId, 'succeeded');
    const deps = { db, ledger: app.services.ledger, accounts: app.services.accounts, transfers: app.services.transfers, provider: app.services.loads.closedRefundDeps.provider };
    expect((await applyClosedRefund(deps, m.rt, await host.simulators.funding.getRefund(refundId), NOW)).state).toBe('settled');
    expect(await journals(settleKey(closedRefundKey(m.transfer.id)))).toBe(1);
    expect(await lateCases(m.transfer.id)).toHaveLength(0);
  });

  it('L4 REFUNDED with a failed refund of ours: one high case, refundState failed', async () => {
    const m = await refused('+12125550906', 'pm_norefund');
    expect(m.rt.state).toBe('failed');
    failedRead(host.simulators.funding, 'REFUNDED');
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    expect(await lateCases(m.transfer.id)).toMatchObject([{ severity: 'high', payload: { refundState: 'failed', failureCode: 'REFUNDED', refundTransferId: m.rt.id, stage: 'after_refusal' } }]);
  });

  it('L4b REFUNDED with no refund of ours (branch 1, after_credit): one high case, refundState none, no refundTransferId', async () => {
    const partyId = await register('+12125550907');
    const provider = 'simulator-late-return';
    const sim = new FundingSimulator(fixedClock(NOW.toISOString()), { credit: true });
    const real = sim.creditWallet!.bind(sim);
    sim.creditWallet = async (input, key) => {
      const r = await real(input, key);
      await db.query(`update identity.user_account set status = 'closed' where party_id = $1`, [partyId]);
      return r;
    };
    const s = app.services;
    const svc = new LoadService({ db, port: sim, credit: sim as Required<FundingSimulator>, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, flags: s.flags, provider });
    await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('funding_account', $1, $3, $2)`, [partyId, `a:${partyId}`, provider]);
    const key = 'late-return-0001';
    await svc.request(partyId, { memberPartyId: partyId, amount: { minor: '6000', currency: 'USD' }, method: 'card', paymentMethodId: 'pm_ok' }, key, NOW);
    const t = (await s.transfers.byKey(key))!;
    expect(t).toMatchObject({ state: 'failed', failureCode: MEMBER_CLOSED });
    expect(await count(`select count(*)::int as n from ops.transfer where idempotency_key = $1`, [closedRefundKey(t.id)])).toBe(0);
    const vendorLoadId = (await svc.vendorLoadOf(t.id))!;
    expect(vendorLoadId).toBeTruthy();
    const before = await journalsOn(t.id);

    failedRead(sim, 'REFUNDED');
    await svc.applyVendorLoad(vendorLoadId, NOW);
    const cs = await lateCases(t.id);
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({ severity: 'high', payload: { transferId: t.id, refundState: 'none', failureCode: 'REFUNDED', stage: 'after_refusal' } });
    expect(cs[0]!.payload).not.toHaveProperty('refundTransferId');
    expect(await journalsOn(t.id)).toBe(before);
  });

  it('L5 RETURNED with a failed refund: one high case, refundState failed', async () => {
    const m = await refused('+12125550908', 'pm_norefund');
    failedRead(host.simulators.funding, 'RETURNED');
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    expect(await lateCases(m.transfer.id)).toMatchObject([{ severity: 'high', payload: { refundState: 'failed', failureCode: 'RETURNED' } }]);
  });

  it('L6 (pin) a load failed with a vendor code, not MEMBER_CLOSED, is still dropped: no case', async () => {
    const partyId = await register('+12125550909');
    const p = await pulled(app.services.loads, partyId);
    expect((await hookFailed(p.vendorLoadId)).status).toBe(200);
    const t = (await app.services.transfers.get(p.transfer.id))!;
    expect(t.state).toBe('failed');
    expect(t.failureCode).not.toBe(MEMBER_CLOSED);
    expect((await hookFailed(p.vendorLoadId)).status).toBe(200);
    failedRead(host.simulators.funding, 'RETURNED');
    await app.services.loads.applyVendorLoad(p.vendorLoadId, NOW);
    expect(await lateCases(p.transfer.id)).toHaveLength(0);
    expect(await app.services.transfers.get(p.transfer.id)).toMatchObject({ state: 'failed', failureCode: t.failureCode });
  });
});


/** The load as `fail(RETURNED)` read it before the refusal committed: live, no failure code. */
function liveOf(load: Transfer): Transfer {
  const { failureCode: _code, ...rest } = load;
  return { ...rest, state: 'submitted' };
}
const oneCase = async (loadId: string) => (await db.query<{ status: string; severity: string; assigned_to: string | null; resolution: string | null; resolved_at: string | null; payload: Record<string, unknown> }>(`select status, severity, assigned_to, resolution, resolved_at, payload from ops.case where dedupe_key = $1`, [closedReturnedCaseKey(loadId)])).rows;
/** A returned case as the merged T-1396 opener wrote it: high, no stage. */
async function legacyCase(m: { transfer: Transfer; partyId: string; rt: Transfer }, o: { status?: string; assignedTo?: string } = {}) {
  await db.query(
    `insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at, assigned_to) values (gen_random_uuid(), 'load_member_closed_returned', $1, 'high', $2, $3::jsonb, $4, $5)`,
    [closedReturnedCaseKey(m.transfer.id), o.status ?? 'open', JSON.stringify({ transferId: m.transfer.id, partyId: m.partyId, refundTransferId: m.rt.id, refundState: 'settled', failureCode: 'RETURNED' }), NOW, o.assignedTo ?? null],
  );
}

describe('T-1408: one reopenable opener for load_member_closed_returned', () => {
  it('X1 the race in its racing order: the live opener then the late opener end critical with stage before_refusal', async () => {
    const m = await refused('+12125551001', 'pm_ok');
    expect(m.rt.state).toBe('settled');
    const live = liveOf((await app.services.transfers.get(m.transfer.id))!);
    await openClosedReturnedCase(db, live, { ...m.rt, state: 'submitted' }, 'RETURNED', NOW);
    await openClosedLateReturnCase(db, (await app.services.transfers.get(m.transfer.id))!, m.rt, 'RETURNED', NOW);
    const cs = await oneCase(m.transfer.id);
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({ status: 'open', severity: 'critical', payload: { refundTransferId: m.rt.id, failureCode: 'RETURNED', stage: 'before_refusal' } });
    failedRead(host.simulators.funding, 'RETURNED');
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    const after = await oneCase(m.transfer.id);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ severity: 'critical' });
  });

  it('X2 the raise: an open and an investigating high row go critical, status and assignee kept, payload raised once', async () => {
    for (const [phone, o] of [['+12125551002', {}], ['+12125551003', { status: 'investigating', assignedTo: 'staff-1' }]] as const) {
      const m = await refused(phone, 'pm_ok');
      await legacyCase(m, o);
      const load = (await app.services.transfers.get(m.transfer.id))!;
      await openClosedLateReturnCase(db, load, m.rt, 'RETURNED', NOW);
      const first = await oneCase(m.transfer.id);
      expect(first).toHaveLength(1);
      expect(first[0]).toMatchObject({ status: o.status ?? 'open', severity: 'critical', assigned_to: o.assignedTo ?? null, payload: { stage: 'after_refusal', raised: { was: 'high', refundState: 'settled', stage: null } } });
      await openClosedLateReturnCase(db, load, m.rt, 'RETURNED', NOW);
      expect(await oneCase(m.transfer.id)).toEqual(first);
    }
  });

  it('X3 reopen: a resolved late-return case is reopened by the next RETURNED read', async () => {
    const m = await refused('+12125551004', 'pm_ok');
    failedRead(host.simulators.funding, 'RETURNED');
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    expect((await oneCase(m.transfer.id))[0]).toMatchObject({ severity: 'critical', payload: { stage: 'after_refusal' } });
    await db.query(`update ops.case set status = 'resolved', resolved_at = $2, resolution = 'checked by hand' where dedupe_key = $1`, [closedReturnedCaseKey(m.transfer.id), NOW]);
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    const cs = await oneCase(m.transfer.id);
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({ status: 'open', severity: 'critical', resolution: null, resolved_at: null, payload: { reopened: { was: 'resolved', resolution: 'checked by hand' } } });
  });

  it('X4 (pin) never lowered: a critical case stays critical and unchanged after a high read', async () => {
    const m = await refused('+12125551005', 'pm_norefund');
    expect(m.rt.state).toBe('failed');
    const load = (await app.services.transfers.get(m.transfer.id))!;
    await openClosedLateReturnCase(db, load, { ...m.rt, state: 'settled' }, 'RETURNED', NOW);
    const before = await oneCase(m.transfer.id);
    expect(before[0]).toMatchObject({ severity: 'critical' });
    failedRead(host.simulators.funding, 'RETURNED');
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    expect(await oneCase(m.transfer.id)).toEqual(before);
  });

  it('X5 (pin) the REFUNDED exclusion: a resolved case stays resolved and no case is opened', async () => {
    const m = await refused('+12125551006', 'pm_ok');
    const load = (await app.services.transfers.get(m.transfer.id))!;
    await openClosedLateReturnCase(db, load, m.rt, 'RETURNED', NOW);
    await db.query(`update ops.case set status = 'resolved', resolved_at = $2, resolution = 'done' where dedupe_key = $1`, [closedReturnedCaseKey(m.transfer.id), NOW]);
    const before = await oneCase(m.transfer.id);
    failedRead(host.simulators.funding, 'REFUNDED');
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    expect(await oneCase(m.transfer.id)).toEqual(before);
    vi.restoreAllMocks();
    const n = await refused('+12125551007', 'pm_ok');
    failedRead(host.simulators.funding, 'REFUNDED');
    await app.services.loads.applyVendorLoad(n.vendorLoadId, NOW);
    expect(await oneCase(n.transfer.id)).toHaveLength(0);
  });

  it('X6 (pin) no nag: the same high read twice leaves the payload unchanged, no raised or reopened', async () => {
    const m = await refused('+12125551008', 'pm_norefund');
    failedRead(host.simulators.funding, 'RETURNED');
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    const first = await oneCase(m.transfer.id);
    expect(first[0]).toMatchObject({ status: 'open', severity: 'high' });
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    const second = await oneCase(m.transfer.id);
    expect(second).toEqual(first);
    expect(second[0]!.payload).not.toHaveProperty('raised');
    expect(second[0]!.payload).not.toHaveProperty('reopened');
  });

  it('X7 the live path: a submitted refund opens critical with stage before_refusal; REFUNDED with a settled one opens high with the stage', async () => {
    const m = await refused('+12125551009', 'pm_ok');
    const live = liveOf((await app.services.transfers.get(m.transfer.id))!);
    await openClosedReturnedCase(db, live, { ...m.rt, state: 'submitted' }, 'RETURNED', NOW);
    expect(await oneCase(m.transfer.id)).toMatchObject([{ status: 'open', severity: 'critical', payload: { stage: 'before_refusal', refundState: 'submitted' } }]);
    const n = await refused('+12125551010', 'pm_ok');
    await openClosedReturnedCase(db, liveOf((await app.services.transfers.get(n.transfer.id))!), { ...n.rt, state: 'settled' }, 'REFUNDED', NOW);
    expect(await oneCase(n.transfer.id)).toMatchObject([{ status: 'open', severity: 'high', payload: { stage: 'before_refusal', refundState: 'settled', failureCode: 'REFUNDED' } }]);
  });

  it('X8 (pin) a failed refund opens the refund-failed case and no returned case', async () => {
    const m = await refused('+12125551011', 'pm_norefund');
    expect(m.rt.state).toBe('failed');
    await openClosedReturnedCase(db, liveOf((await app.services.transfers.get(m.transfer.id))!), m.rt, 'RETURNED', NOW);
    expect(await oneCase(m.transfer.id)).toHaveLength(0);
    expect((await cases('load_member_closed_refund_failed')).filter((c) => c.dedupe_key === `load-member-closed-refund:${m.transfer.id}`)).toHaveLength(1);
  });

  it('X9 the raise keeps reopened: a resolved high legacy row comes back open, critical, with reopened and raised', async () => {
    const m = await refused('+12125551012', 'pm_ok');
    await legacyCase(m, { status: 'resolved' });
    await db.query(`update ops.case set resolved_at = $2, resolution = 'checked by hand' where dedupe_key = $1`, [closedReturnedCaseKey(m.transfer.id), NOW]);
    await openClosedLateReturnCase(db, (await app.services.transfers.get(m.transfer.id))!, m.rt, 'RETURNED', NOW);
    const cs = await oneCase(m.transfer.id);
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({ status: 'open', severity: 'critical', payload: { stage: 'after_refusal', reopened: { was: 'resolved', resolution: 'checked by hand' }, raised: { was: 'high', refundState: 'settled', stage: 'after_refusal' } } });
  });

  it('X10 (pin) the reverse order: the late opener then the live opener end critical with stage after_refusal', async () => {
    const m = await refused('+12125551013', 'pm_ok');
    const load = (await app.services.transfers.get(m.transfer.id))!;
    await openClosedLateReturnCase(db, load, m.rt, 'RETURNED', NOW);
    await openClosedReturnedCase(db, liveOf(load), m.rt, 'RETURNED', NOW);
    const cs = await oneCase(m.transfer.id);
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({ status: 'open', severity: 'critical', payload: { stage: 'after_refusal' } });
  });
});

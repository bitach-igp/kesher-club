// A vendor return against a closed-load refund that has not been sent (T-1396, REQ-WAL-005, REQ-WAL-002). TST-WAL-005, TST-WAL-002: the refund is
// sent only after a `submit` taken under the load row's lock while the load is live; a return that finds the refund still `created` cancels it
// and reverses `:closed` itself, so the payer is not refunded after the vendor reported the money returned.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, Secret } from '@zuz/domain';
import { FundingError, fixedClock, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createPiiCipher } from '../crypto/pii.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { settleKey, type LoadInput, type LoadService } from './loads.ts';
import { closedKey, closedRefundKey, refuseClosed, type ClosedDeps, type ClosedSteps } from './load-closed.ts';
import { FUNDING_PROVIDER } from './load-workflow.ts';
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


const refExists = (refundId: string) => count(`select count(*)::int as n from ops.external_ref where entity_type = 'refund' and entity_id = $1`, [refundId]);
const returnedCases = async (loadId: string) => (await cases('load_member_closed_returned')).filter((c) => c.dedupe_key === `load-member-closed-returned:${loadId}`);
const refundFailedCases = async (loadId: string) => (await cases('load_member_closed_refund_failed')).filter((c) => c.dedupe_key === `load-member-closed-refund:${loadId}`);
const vendorReturn = (vendorLoadId: string) => hook(host.simulators.funding.webhookFor(vendorLoadId, 'failed'));

/** The refund transfer's `submit` is the point between A's create and A's send: `before` runs there, once, then the real submit goes on. */
function atSubmit(refundKey: string, before: () => Promise<void>): void {
  const real = app.services.transfers.apply.bind(app.services.transfers);
  let ran = false;
  vi.spyOn(app.services.transfers, 'apply').mockImplementation(async (...a: Parameters<typeof real>) => {
    if (!ran && a[1] === 'submit' && a[0] === (await app.services.transfers.byKey(refundKey))?.id) {
      ran = true;
      await before();
    }
    return real(...a);
  });
}

describe('TST-WAL-005, TST-WAL-002: a return meets a closed-load refund that has not been sent', () => {
  it('R1 the window: a return before A\'s submit cancels the refund, reverses :closed once, and the vendor is never asked to refund', async () => {
    const m = await closedWithPulled('+12125550801');
    const refund = vi.spyOn(host.simulators.funding, 'refund');
    const rkey = closedRefundKey(m.transfer.id);
    atSubmit(rkey, async () => {
      expect((await app.services.transfers.byKey(rkey))!.state).toBe('created');
      expect((await vendorReturn(m.vendorLoadId)).status).toBe(200);
    });
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);

    expect(refund).not.toHaveBeenCalled();
    const rt = (await app.services.transfers.byKey(rkey))!;
    expect(rt.state).toBe('cancelled');
    expect(await refExists(rt.id)).toBe(0);
    expect(await journals(`${closedKey(m.key)}:reversal`)).toBe(1);
    expect(await journals(settleKey(rkey))).toBe(0);
    expect(await suspenseNet(m.transfer.id, rt.id)).toBe(0n);
    expect(await partnerNet(m.transfer.id, rt.id)).toBe(0n);
    const load = (await app.services.transfers.get(m.transfer.id))!;
    expect(load.state).toBe('failed');
    expect(load.failureCode).not.toBe(MEMBER_CLOSED);
    expect(await returnedCases(m.transfer.id)).toHaveLength(0);
    expect(await refundFailedCases(m.transfer.id)).toHaveLength(0);
    // The webhook again changes nothing.
    vi.restoreAllMocks();
    const again = vi.spyOn(host.simulators.funding, 'refund');
    expect((await vendorReturn(m.vendorLoadId)).status).toBe(200);
    expect(again).not.toHaveBeenCalled();
    expect(await journals(`${closedKey(m.key)}:reversal`)).toBe(1);
    expect((await app.services.transfers.byKey(rkey))!.state).toBe('cancelled');
    expect(await returnedCases(m.transfer.id)).toHaveLength(0);
  });

  it('R2 the crash form: A dies after creating the refund; the return cancels it and reverses :closed; A\'s rerun makes no vendor call', async () => {
    const m = await closedWithPulled('+12125550802');
    const refund = vi.spyOn(host.simulators.funding, 'refund');
    const rkey = closedRefundKey(m.transfer.id);
    atSubmit(rkey, async () => {
      throw new Error('crash after create');
    });
    await expect(app.services.loads.applyVendorLoad(m.vendorLoadId, NOW)).rejects.toThrow('crash after create');
    vi.mocked(app.services.transfers.apply).mockRestore();
    const rt = (await app.services.transfers.byKey(rkey))!;
    expect(rt.state).toBe('created');

    expect((await vendorReturn(m.vendorLoadId)).status).toBe(200);
    expect((await app.services.transfers.byKey(rkey))!.state).toBe('cancelled');
    expect(await journals(`${closedKey(m.key)}:reversal`)).toBe(1);
    expect(await suspenseNet(m.transfer.id, rt.id)).toBe(0n);
    expect(await partnerNet(m.transfer.id, rt.id)).toBe(0n);
    const load = (await app.services.transfers.get(m.transfer.id))!;
    expect(load.state).toBe('failed');
    expect(load.failureCode).not.toBe(MEMBER_CLOSED);
    expect(await returnedCases(m.transfer.id)).toHaveLength(0);

    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    expect(refund).not.toHaveBeenCalled();
    expect((await app.services.transfers.byKey(rkey))!.state).toBe('cancelled');
    expect(await journals(`${closedKey(m.key)}:reversal`)).toBe(1);
    expect(await journals(settleKey(rkey))).toBe(0);
  });

  it('R3 pin: A\'s submit commits first, the return lands before the vendor call: :closed stays, one returned case, one vendor call', async () => {
    const m = await closedWithPulled('+12125550803');
    const real = host.simulators.funding.refund.bind(host.simulators.funding);
    let ran = false;
    const refund = vi.spyOn(host.simulators.funding, 'refund').mockImplementation(async (...a: Parameters<typeof real>) => {
      if (!ran) {
        ran = true;
        expect((await app.services.transfers.byKey(closedRefundKey(m.transfer.id)))!.state).toBe('submitted');
        await vendorReturn(m.vendorLoadId);
      }
      return real(...a);
    });
    // A's closing `fail(MEMBER_CLOSED)` meets a load the return already failed and throws; the failed load is never swept again.
    await expect(app.services.loads.applyVendorLoad(m.vendorLoadId, NOW)).rejects.toThrow(/Cannot fail a transfer that is failed/);
    expect(refund).toHaveBeenCalledTimes(1);
    expect(await journals(`${closedKey(m.key)}:reversal`)).toBe(0);
    expect(await returnedCases(m.transfer.id)).toHaveLength(1);
    expect((await app.services.transfers.get(m.transfer.id))!.state).toBe('failed');
  });

  it('R4 pin: the return\'s cancel finds the refund already submitted: it loses, :closed stays, exactly one returned case', async () => {
    const m = await closedWithPulled('+12125550804');
    const rkey = closedRefundKey(m.transfer.id);
    atSubmit(rkey, async () => {
      throw new Error('crash after create');
    });
    await expect(app.services.loads.applyVendorLoad(m.vendorLoadId, NOW)).rejects.toThrow('crash after create');
    vi.mocked(app.services.transfers.apply).mockRestore();
    const rt = (await app.services.transfers.byKey(rkey))!;
    expect(rt.state).toBe('created');
    const real = app.services.transfers.apply.bind(app.services.transfers);
    let ran = false;
    vi.spyOn(app.services.transfers, 'apply').mockImplementation(async (...a: Parameters<typeof real>) => {
      if (!ran && a[0] === rt.id && a[1] === 'cancel') {
        ran = true;
        await real(rt.id, 'submit', NOW);
      }
      return real(...a);
    });
    // R4 cannot be a true pin on today's code: nothing cancels today, so `ran` stays false there. After the fix the cancel runs and loses.
    expect((await vendorReturn(m.vendorLoadId)).status).toBe(200);
    expect(ran).toBe(true);
    expect((await app.services.transfers.byKey(rkey))!.state).toBe('submitted');
    expect(await journals(`${closedKey(m.key)}:reversal`)).toBe(0);
    expect(await returnedCases(m.transfer.id)).toHaveLength(1);
    expect((await app.services.transfers.get(m.transfer.id))!.state).toBe('failed');
  });

  it('R5 a no-ref rerun on a returned load: the gate stops the vendor call, the refund stays submitted with no ref', async () => {
    const m = await closedWithPulled('+12125550805');
    const real = host.simulators.funding.refund.bind(host.simulators.funding);
    const refund = vi.spyOn(host.simulators.funding, 'refund').mockRejectedValueOnce(new FundingError('PROVIDER_UNAVAILABLE', 'down')).mockImplementation(real);
    await expect(app.services.loads.applyVendorLoad(m.vendorLoadId, NOW)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(refund).toHaveBeenCalledTimes(1);
    const rkey = closedRefundKey(m.transfer.id);
    const rt = (await app.services.transfers.byKey(rkey))!;
    expect(rt.state).toBe('submitted');
    // The submitted load a concurrent run read before the return.
    const stale = (await app.services.transfers.get(m.transfer.id))!;
    expect(stale.state).toBe('submitted');
    expect((await vendorReturn(m.vendorLoadId)).status).toBe(200);
    expect((await app.services.transfers.get(m.transfer.id))!.state).toBe('failed');
    expect(await returnedCases(m.transfer.id)).toHaveLength(1);

    const d: ClosedDeps = { db, port: host.simulators.funding, ledger: app.services.ledger, accounts: app.services.accounts, transfers: app.services.transfers, provider: FUNDING_PROVIDER };
    const steps: ClosedSteps = {
      creditMayHaveMoved: async () => undefined,
      fail: async (t) => (await app.services.transfers.get(t.id))!,
      recordAsked: async () => undefined,
      vendorLoadOf: async () => m.vendorLoadId,
    };
    const out = await refuseClosed(d, steps, stale, { loadId: m.vendorLoadId, status: 'succeeded' }, NOW);
    expect(out.state).toBe('failed');
    expect(refund).toHaveBeenCalledTimes(1);
    expect((await app.services.transfers.byKey(rkey))!.state).toBe('submitted');
    expect(await refExists(rt.id)).toBe(0);
    expect(await journals(`${closedKey(m.key)}:reversal`)).toBe(0);
    expect(await returnedCases(m.transfer.id)).toHaveLength(1);
  });
});

describe('TST-WAL-005: a refund cancelled by a return is never sent', () => {
  it('R7 refundClosed finds the refund cancelled: it throws refund_cancelled, raceLost returns the load as the return left it, and no vendor call is made', async () => {
    const m = await closedWithPulled('+12125550806');
    const rkey = closedRefundKey(m.transfer.id);
    atSubmit(rkey, async () => {
      expect((await vendorReturn(m.vendorLoadId)).status).toBe(200);
    });
    await app.services.loads.applyVendorLoad(m.vendorLoadId, NOW);
    vi.restoreAllMocks();
    expect((await app.services.transfers.byKey(rkey))!.state).toBe('cancelled');
    const stale = { ...(await app.services.transfers.get(m.transfer.id))!, state: 'submitted' as const };
    const refund = vi.spyOn(host.simulators.funding, 'refund');
    const reached = vi.spyOn(app.services.transfers, 'create');
    const d: ClosedDeps = { db, port: host.simulators.funding, ledger: app.services.ledger, accounts: app.services.accounts, transfers: app.services.transfers, provider: FUNDING_PROVIDER };
    const steps: ClosedSteps = { creditMayHaveMoved: async () => undefined, fail: async () => { throw new Error('fail must not be called'); }, recordAsked: async () => undefined, vendorLoadOf: async () => m.vendorLoadId };
    const out = await refuseClosed(d, steps, stale, { loadId: m.vendorLoadId, status: 'succeeded' }, NOW);
    expect(out.state).toBe('failed');
    expect(refund).not.toHaveBeenCalled();
    expect(reached).not.toHaveBeenCalled();
    expect((await app.services.transfers.byKey(rkey))!.state).toBe('cancelled');
    expect(await journals(`${closedKey(m.key)}:reversal`)).toBe(1);
    expect(await journals(closedKey(m.key))).toBe(1);
    expect(await returnedCases(m.transfer.id)).toHaveLength(0);
    expect(await refundFailedCases(m.transfer.id)).toHaveLength(0);
  });
});

describe('source guards (T-1396)', () => {
  const src = readFileSync(new URL('./load-closed.ts', import.meta.url), 'utf8');
  it('refundClosed calls port.refund only after the gated submit or the no-ref gate; the header states the lock order', () => {
    const body = src.slice(src.indexOf('async function refundClosed('), src.indexOf('const unavailable'));
    expect(body.indexOf('sendGate(')).toBeGreaterThan(-1);
    expect(body.indexOf('noRefGate(')).toBeGreaterThan(-1);
    expect(body.indexOf('sendGate(')).toBeLessThan(body.indexOf('d.port.refund('));
    expect(body.indexOf('noRefGate(')).toBeLessThan(body.indexOf('d.port.refund('));
    expect(src).toMatch(/REFUND transfer's row first[\s\S]*THEN the LOAD transfer's row/);
  });
});

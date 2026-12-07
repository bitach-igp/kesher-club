// FX (T-0509, REQ-FX-001/002) end to end over PGlite and the FX simulator with real passkeys and
// step-up. TST-FX-001: a quote shows rate, markup and total and expires at +30 s; converting an expired
// quote answers QUOTE_EXPIRED and a fresh quote converts. TST-FX-002: a 0.75 % plan writes
// fx_markup_bps=75 on the journal, and fx_position and fee_income post, balanced per currency.
// TST-FX-003/004 (T-0513): quotes are priced from the club's published rate and carry its version, the
// journal too; a port rate past its 15 minutes refuses the quote with PROVIDER_UNAVAILABLE until the
// next one is published; a manual rate holds. T-0522: a quote is a row, so one API instance converts
// what another issued, and a quote is spent once.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { fixedClock, FxError, FxRouter, FxSimulator, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type FxPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { DEFAULT_FX_MARKUP_BPS } from '../billing/plans.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { runLoad } from '../wallet/loads.ts';
import { FxService, rateString, settleKey, STALE_CONVERSION_MS, type FxConversionView, type FxQuoteView } from './service.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
const NOW = new Date('2026-11-10T09:00:00Z');
let now = NOW;
let member = '';
let access = '';
let stepUpToken = '';

const call = (method: string, url: string, body?: unknown, h: Record<string, string> = {}) => dispatch(app, { method, url, headers: { authorization: `Bearer ${access}`, ...h }, rawBody: body === undefined ? '' : JSON.stringify(body), now });
const quote = (from: { minor: string; currency: string }, to: string, key: string) => call('POST', '/v1/fx/quotes', { from, to }, { 'idempotency-key': key });
const convert = (quoteId: string, key: string, h: Record<string, string> = {}) => call('POST', '/v1/fx/conversions', { quoteId }, { 'idempotency-key': key, 'x-step-up': stepUpToken, ...h });
/** Moves the test clock and the simulators' clock together. */
const advance = (ms: number) => {
  host.clock.advance(ms);
  now = new Date(now.getTime() + ms);
};
/** Finance holds the club rate at 3.70 from `when` (two approvers); a manual rate lasts 24 hours (T-0546), so a test that runs days on sets its own. */
async function holdManual(when: Date) {
  const s = app.services;
  const proposed = await s.rates.propose('USD/ILS', 3_700_000n, { partyId: uuidv7(when), role: 'finance', subject: 'auth0|finance-a' }, 'Fixing', when);
  await s.rates.approve(proposed.rate.id, { partyId: uuidv7(when), role: 'finance' }, when);
  return proposed.rate;
}
const purse = async (currency: 'USD' | 'ILS') => (await app.services.accounts.purses(member)).find((p) => p.currency === currency)!.available.minor;
const systemBalance = async (type: string, currency: string) => BigInt((await db.query<{ b: string }>(`select coalesce(sum(p.amount_minor), 0)::text as b from ledger.posting p join ledger.account a on a.id = p.account_id where a.type = $1 and a.currency = $2`, [type, currency])).rows[0]!.b);

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'fx.enabled': true }) });
  const s = app.services;
  const started = await s.otp.start({ phone: '+972506000001', locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa', response: await device.register(r1.options!) });
  access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  member = principal.partyId;
  const su = await s.stepUp.start(principal);
  stepUpToken = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
  await runLoad(s.loads, { payerPartyId: member, memberPartyId: member, method: 'card', amount: money(50_000n, 'USD'), paymentMethodId: 'pm_ok' }, 'fx-fund-usd', now);
  // The worker's refresh job would do this: the club rate is the simulator's mid, published for 15 minutes.
  await s.rates.publishFromPort('USD/ILS', 3_710_000n, now);
}, 60_000);
afterAll(async () => db.close());

describe('TST-FX-001: quotes lock for 30 s', () => {
  it('a $100 → ₪ quote carries the rate, the markup and the total and expires at +30 s; the same key is the same quote', async () => {
    const r = await quote({ minor: '10000', currency: 'USD' }, 'ILS', 'fx-quote-1');
    expect(r.status).toBe(201);
    const q = r.body as FxQuoteView;
    // $100 × 3.71 = ₪371.00 gross; 0.75 % = ₪2.78 markup (half-up); the member receives ₪368.22.
    expect(q).toEqual({ quoteId: expect.any(String), from: { minor: '10000', currency: 'USD' }, total: { minor: '36822', currency: 'ILS' }, markup: { minor: '278', currency: 'ILS' }, markupBps: Number(DEFAULT_FX_MARKUP_BPS), rate: '3.710000', rateVersion: 1, quotedAt: NOW.toISOString(), expiresAt: new Date(NOW.getTime() + 30_000).toISOString() });
    expect(rateString(269_542n)).toBe('0.269542');
    expect((await quote({ minor: '10000', currency: 'USD' }, 'ILS', 'fx-quote-1')).body).toEqual(q);
    // Validation and the balance.
    expect((await quote({ minor: '10000', currency: 'USD' }, 'USD', 'fx-quote-same')).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await quote({ minor: '0', currency: 'USD' }, 'ILS', 'fx-quote-zero')).body).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect((await quote({ minor: '100000', currency: 'USD' }, 'ILS', 'fx-quote-poor')).body).toMatchObject({ code: 'INSUFFICIENT_FUNDS', available: '50000' });
    expect((await quote({ minor: '100', currency: 'ILS' }, 'USD', 'fx-quote-noils')).body).toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
  });

  it('converting an expired quote answers QUOTE_EXPIRED and moves nothing; a fresh quote converts once, under the step-up', async () => {
    const q = (await quote({ minor: '10000', currency: 'USD' }, 'ILS', 'fx-quote-2')).body as FxQuoteView;
    advance(30_001);
    const late = await convert(q.quoteId, 'fx-convert-late');
    expect(late.body).toMatchObject({ status: 409, code: 'QUOTE_EXPIRED', quoteId: q.quoteId });
    expect(await purse('USD')).toBe(50_000n);
    expect(await purse('ILS')).toBe(0n);
    expect(await app.services.transfers.byKey('fx-convert-late')).toBeUndefined();
    expect((await convert('fxq_nope', 'fx-convert-ghost')).body).toMatchObject({ code: 'QUOTE_EXPIRED' });

    const fresh = (await quote({ minor: '10000', currency: 'USD' }, 'ILS', 'fx-quote-3')).body as FxQuoteView;
    expect(fresh.quoteId).not.toBe(q.quoteId);
    expect((await convert(fresh.quoteId, 'fx-convert-1', { 'x-step-up': '' })).body).toMatchObject({ code: 'STEP_UP_REQUIRED' });
    const c = await convert(fresh.quoteId, 'fx-convert-1');
    expect(c.status).toBe(201);
    expect(c.body).toEqual({ conversionId: expect.any(String), quoteId: fresh.quoteId, from: { minor: '10000', currency: 'USD' }, total: { minor: '36822', currency: 'ILS' }, status: 'settled' });
    expect(await purse('USD')).toBe(40_000n);
    expect(await purse('ILS')).toBe(36_822n);
    // Again with the same key: the same conversion, nothing more moves. The quote is spent for any other key.
    expect((await convert(fresh.quoteId, 'fx-convert-1')).body).toEqual(c.body);
    expect((await convert(fresh.quoteId, 'fx-convert-again')).body).toMatchObject({ code: 'QUOTE_EXPIRED' });
    expect(await purse('USD')).toBe(40_000n);
    expect((await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [settleKey('fx-convert-1')])).rows[0]).toEqual({ n: 1 });
  });
});

describe('TST-FX-002: the markup on the journal', () => {
  it('a 0.75 % plan writes fx_markup_bps=75 on the journal; fx_position and fee_income post, balanced per currency', async () => {
    const t = (await app.services.transfers.byKey('fx-convert-1'))!;
    expect(t).toMatchObject({ kind: 'fx', state: 'settled', fromPartyId: member, toPartyId: member, amount: money(10_000n, 'USD') });
    const j = (await db.query<{ kind: string; metadata: Record<string, unknown> }>(`select kind, metadata from ledger.journal where id = $1`, [t.journalId])).rows[0]!;
    expect(j.kind).toBe('fx');
    expect(j.metadata).toMatchObject({ fx_markup_bps: 75, fx_rate_version: 1, rate: '3.710000', rateScaled: '3710000', from: { minor: '10000', currency: 'USD' }, total: { minor: '36822', currency: 'ILS' }, markup: { minor: '278', currency: 'ILS' }, vendor: { rate: '3.710000', total: { minor: '37100', currency: 'ILS' } } });
    const postings = (await db.query<{ type: string; currency: string; amount_minor: string }>(`select a.type::text, p.currency::text, p.amount_minor::text from ledger.posting p join ledger.account a on a.id = p.account_id where p.journal_id = $1 order by p.currency::text, a.type::text`, [t.journalId])).rows;
    expect(postings).toEqual([
      { type: 'fee_income', currency: 'ILS', amount_minor: '-278' },
      { type: 'fx_position', currency: 'ILS', amount_minor: '37100' },
      { type: 'wallet', currency: 'ILS', amount_minor: '-36822' },
      { type: 'fx_position', currency: 'USD', amount_minor: '-10000' },
      { type: 'pending', currency: 'USD', amount_minor: '10000' }, // paid out of the reserve taken before the vendor call (T-0546)
    ]);
    expect(await systemBalance('fee_income', 'ILS')).toBe(-278n);
    expect(await systemBalance('fx_position', 'ILS')).toBe(37_100n);
    expect(await systemBalance('fx_position', 'USD')).toBe(-10_000n);
  });

  it('the plan\'s own markup wins over the default: a 1.25 % plan writes 125', async () => {
    const s = app.services;
    await s.plans.ensurePlan('premium', 'Premium');
    await s.plans.createVersion({ planCode: 'premium', price: money(9_900n, 'USD'), termMonths: 12, entitlements: {}, fxMarkupBps: 125n, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
    const m = await s.memberships.create({ idempotencyKey: `m-fx-${member}`, memberPartyId: member, funderPartyId: member, funderEmail: 'f@example.com', planCode: 'premium' }, now);
    await s.memberships.setStatus(m.id, 'active', now);
    expect(await s.fx.markupFor(member)).toBe(125n);
    const q = (await quote({ minor: '10000', currency: 'USD' }, 'ILS', 'fx-quote-premium')).body as FxQuoteView;
    // ₪371.00 gross; 1.25 % = ₪4.64 (half-up from 4.6375); ₪366.36 received.
    expect(q).toMatchObject({ markupBps: 125, markup: { minor: '464', currency: 'ILS' }, total: { minor: '36636', currency: 'ILS' } });
    const c = (await convert(q.quoteId, 'fx-convert-premium')).body as FxConversionView;
    expect(c.status).toBe('settled');
    const t = (await s.transfers.byKey('fx-convert-premium'))!;
    const meta = (await db.query<{ metadata: Record<string, unknown> }>(`select metadata from ledger.journal where id = $1`, [t.journalId])).rows[0]!.metadata;
    expect(meta['fx_markup_bps']).toBe(125);
    expect(await purse('ILS')).toBe(36_822n + 36_636n);
    // The other way round, with the shekels: the pair's inverse rate.
    const back = (await quote({ minor: '37100', currency: 'ILS' }, 'USD', 'fx-quote-back')).body as FxQuoteView;
    expect(back).toMatchObject({ rate: '0.269542', from: { minor: '37100', currency: 'ILS' } });
    await s.memberships.setStatus(m.id, 'cancelled', now);
    expect(await s.fx.markupFor(member)).toBe(DEFAULT_FX_MARKUP_BPS);
  });

  it('an FX outage leaves the conversion retryable under the same key; the flag off answers FEATURE_OFF', async () => {
    const q = (await quote({ minor: '999999', currency: 'USD' }, 'ILS', 'fx-quote-outage')).body;
    expect(q).toMatchObject({ code: 'INSUFFICIENT_FUNDS' }); // the outage fixture is larger than the purse; fund it
    await runLoad(app.services.loads, { payerPartyId: member, memberPartyId: member, method: 'card', amount: money(1_000_000n, 'USD'), paymentMethodId: 'pm_ok' }, 'fx-fund-big', now);
    const q2 = (await quote({ minor: '999999', currency: 'USD' }, 'ILS', 'fx-quote-outage-2')).body as FxQuoteView;
    const r = await convert(q2.quoteId, 'fx-convert-outage');
    expect(r.body).toMatchObject({ status: 503, code: 'PROVIDER_UNAVAILABLE' });
    const t = (await app.services.transfers.byKey('fx-convert-outage'))!;
    expect(t.state).toBe('submitted');
    expect((await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [settleKey('fx-convert-outage')])).rows[0]).toEqual({ n: 0 });

    const off = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, identity: app.services.identity, flags: new StaticFlags(undefined, { 'wallet.enabled': true }) });
    await expect(off.services.fx.quote(member, { from: { minor: '100', currency: 'USD' }, to: 'ILS' }, 'fx-off-1', now)).rejects.toMatchObject({ code: 'FEATURE_OFF' });
  });
});

describe('TST-FX-003/004: the club rate behind every quote', () => {
  it('a port rate past its 15 minutes refuses the quote with PROVIDER_UNAVAILABLE and creates nothing; the next published rate prices the next quote and reaches the journal', async () => {
    const s = app.services;
    const later = new Date(NOW.getTime() + 16 * 60_000);
    await expect(s.fx.quote(member, { from: { minor: '10000', currency: 'USD' }, to: 'ILS' }, 'fx-stale-1', later)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const v2 = (await s.rates.publishFromPort('USD/ILS', 3_800_000n, later))!;
    const q = await s.fx.quote(member, { from: { minor: '10000', currency: 'USD' }, to: 'ILS' }, 'fx-stale-2', later);
    // $100 × 3.80 = ₪380.00 gross; 0.75 % = ₪2.85; ₪377.15 received, from rate version 2.
    expect(q).toMatchObject({ rate: '3.800000', rateVersion: v2.version, total: { minor: '37715', currency: 'ILS' }, markup: { minor: '285', currency: 'ILS' } });
    const c = await s.fx.convert(member, { quoteId: q.quoteId }, 'fx-stale-2-convert', later);
    expect(c.status).toBe('settled');
    const t = (await s.transfers.byKey('fx-stale-2-convert'))!;
    const meta = (await db.query<{ metadata: Record<string, unknown> }>(`select metadata from ledger.journal where id = $1`, [t.journalId])).rows[0]!.metadata;
    // The member got the club rate; the vendor filled at its own 3.71, and the journal says both.
    expect(meta).toMatchObject({ fx_rate_version: v2.version, fx_rate_id: v2.id, rate: '3.800000', vendor: { rate: '3.710000' } });
    // A manual rate holds past the port window, for at most 24 hours (T-0546): finance sets 3.70 and a quote 23 hours later uses it; a quote after 24 hours is refused.
    const proposed = { rate: await holdManual(later) };
    const dayLater = new Date(later.getTime() + 23 * 60 * 60_000);
    await expect(s.fx.quote(member, { from: { minor: '10000', currency: 'USD' }, to: 'ILS' }, 'fx-manual-lapsed', new Date(later.getTime() + 24 * 60 * 60_000 + 1))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await s.fx.quote(member, { from: { minor: '10000', currency: 'USD' }, to: 'ILS' }, 'fx-manual-1', dayLater)).toMatchObject({ rate: '3.700000', rateVersion: proposed.rate.version, total: { minor: '36722', currency: 'ILS' } });
  });
});

describe('T-0520: a failed vendor leg closes the conversion (SEQ-08)', () => {
  /** The FX simulator behind a switch: ok, an outage, or a reject at convert. */
  const scripted = () => {
    const sim = host.simulators.fx;
    const port = {
      mode: 'ok' as 'ok' | 'outage' | 'reject',
      /** Runs inside the vendor call (T-0546): what the member can do while the conversion is out at the vendor. */
      during: undefined as undefined | (() => Promise<void>),
      async quote(input: Parameters<FxPort['quote']>[0]) {
        await port.during?.();
        return sim.quote(input);
      },
      async convert(quoteId: string, key: string) {
        if (port.mode === 'outage') throw new FxError('PROVIDER_UNAVAILABLE', 'scripted outage');
        if (port.mode === 'reject') throw new FxError('VALIDATION_FAILED', 'scripted reject');
        return sim.convert(quoteId, key);
      },
    };
    const s = app.services;
    const svc = new FxService({ db, port, rates: s.rates, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, plans: s.plans, flags: s.flags });
    return { port, svc };
  };
  const journals = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [settleKey(key)])).rows[0]!.n;
  const usd10 = { from: { minor: '1000', currency: 'USD' }, to: 'ILS' };

  it('a reject fails the conversion and voids the quote with no journal; a replay answers the same', async () => {
    // Two days on: finance holds the manual 3.70 rate again (the earlier one lapsed after 24 hours).
    const t0 = new Date(NOW.getTime() + 2 * 86_400_000);
    await holdManual(t0);
    const { port, svc } = scripted();
    const q = await svc.quote(member, usd10, 'fx-t0520-reject-q', t0);
    port.mode = 'reject';
    await expect(svc.convert(member, { quoteId: q.quoteId }, 'fx-t0520-reject', t0)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    const t = (await app.services.transfers.byKey('fx-t0520-reject'))!;
    expect(t).toMatchObject({ state: 'failed', failureCode: 'VALIDATION_FAILED' });
    expect(await journals('fx-t0520-reject')).toBe(0);
    port.mode = 'ok';
    await expect(svc.convert(member, { quoteId: q.quoteId }, 'fx-t0520-reject', t0)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(svc.convert(member, { quoteId: q.quoteId }, 'fx-t0520-reject-2', t0)).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
    expect((await app.services.transfers.history(t.id)).filter((e) => e.to === 'failed')).toHaveLength(1);
  });

  it('an outage stays retryable while the quote lives and settles once; after the quote expired the retry fails it', async () => {
    // Two days on: finance holds the manual 3.70 rate again (the earlier one lapsed after 24 hours).
    const t0 = new Date(NOW.getTime() + 2 * 86_400_000);
    await holdManual(t0);
    const { port, svc } = scripted();
    const q = await svc.quote(member, usd10, 'fx-t0520-retry-q', t0);
    port.mode = 'outage';
    await expect(svc.convert(member, { quoteId: q.quoteId }, 'fx-t0520-retry', t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((await app.services.transfers.byKey('fx-t0520-retry'))!.state).toBe('submitted');
    port.mode = 'ok';
    expect(await svc.convert(member, { quoteId: q.quoteId }, 'fx-t0520-retry', new Date(t0.getTime() + 10_000))).toMatchObject({ status: 'settled' });
    expect(await journals('fx-t0520-retry')).toBe(1);

    const q2 = await svc.quote(member, usd10, 'fx-t0520-late-q', t0);
    port.mode = 'outage';
    await expect(svc.convert(member, { quoteId: q2.quoteId }, 'fx-t0520-late', t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    port.mode = 'ok';
    await expect(svc.convert(member, { quoteId: q2.quoteId }, 'fx-t0520-late', new Date(t0.getTime() + 31_000))).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
    expect(await app.services.transfers.byKey('fx-t0520-late')).toMatchObject({ state: 'failed', failureCode: 'QUOTE_EXPIRED' });
    expect(await journals('fx-t0520-late')).toBe(0);
  });

  describe('T-0546: the amount is reserved before the vendor call (F51)', () => {
    /** Its own member, so the stale sweep (which voids every stuck conversion) and earlier tests cannot move its purse. */
    let trader = '';
    beforeAll(async () => {
      const s = app.services;
      trader = uuidv7(NOW);
      await s.accounts.provisionMember(trader);
      await s.ledger.post({
        idempotencyKey: `fund:t0546:${trader}`,
        kind: 'load',
        postings: [
          { accountId: await s.accounts.systemAccount('partner_settlement', 'USD'), currency: 'USD', amountMinor: 100_000n },
          { accountId: await s.accounts.memberAccount(trader, 'wallet', 'USD'), currency: 'USD', amountMinor: -100_000n },
        ],
      });
    });
    const purseUsd = async () => {
      const p = (await app.services.accounts.purses(trader)).find((x) => x.currency === 'USD')!;
      return { available: p.available.minor, holds: p.holds.minor };
    };
    const unreserved = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [`${key}:unreserve`])).rows[0]!.n;
    const t0 = new Date(NOW.getTime() + 2 * 86_400_000);
    const ready = async () => {
      if (!(await app.services.rates.current('USD/ILS', t0))) await holdManual(t0);
    };

    it('while the vendor is called the amount is out of `available`; a settled conversion posts from the reserve and leaves nothing held', async () => {
      await ready();
      const { port, svc } = scripted();
      const before = await purseUsd();
      const q = await svc.quote(trader, usd10, 'fx-t0546-ok-q', t0);
      let during: { available: bigint; holds: bigint } | undefined;
      port.during = async () => {
        during = await purseUsd();
      };
      expect(await svc.convert(trader, { quoteId: q.quoteId }, 'fx-t0546-ok', t0)).toMatchObject({ status: 'settled' });
      expect(during).toEqual({ available: before.available - 1_000n, holds: before.holds + 1_000n });
      expect(await purseUsd()).toEqual({ available: before.available - 1_000n, holds: before.holds });
      expect(await unreserved('fx-t0546-ok')).toBe(0);
    });

    it('a vendor reject returns the reserve once, a replay does not return it again', async () => {
      await ready();
      const { port, svc } = scripted();
      const before = await purseUsd();
      const q = await svc.quote(trader, usd10, 'fx-t0546-rej-q', t0);
      port.mode = 'reject';
      await expect(svc.convert(trader, { quoteId: q.quoteId }, 'fx-t0546-rej', t0)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(await purseUsd()).toEqual(before);
      expect(await unreserved('fx-t0546-rej')).toBe(1);
      port.mode = 'ok';
      await expect(svc.convert(trader, { quoteId: q.quoteId }, 'fx-t0546-rej', t0)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(await purseUsd()).toEqual(before);
      expect(await unreserved('fx-t0546-rej')).toBe(1);
    });

    it('a crash after the settle journal posted (before the transfer settled) is finished by a retry or the sweep: never reserved again, never returned', async () => {
      await ready();
      const { svc } = scripted();
      const before = await purseUsd();
      const transfers = app.services.transfers;
      const real = transfers.apply.bind(transfers);
      const crashOnce = async () => {
        let boom = true;
        transfers.apply = async (id, event, at, extra) => {
          if (event === 'settle' && boom) {
            boom = false;
            throw new Error('db down');
          }
          return real(id, event, at, extra);
        };
      };
      // (a) a retry with the same key finishes it.
      const q = await svc.quote(trader, usd10, 'fx-t0546-crash-q', t0);
      await crashOnce();
      await expect(svc.convert(trader, { quoteId: q.quoteId }, 'fx-t0546-crash', t0)).rejects.toThrow('db down');
      transfers.apply = real;
      const t = (await transfers.byKey('fx-t0546-crash'))!;
      expect(t.state).toBe('submitted');
      expect(await journals('fx-t0546-crash')).toBe(1);
      const later = new Date(t0.getTime() + STALE_CONVERSION_MS + 1); // the quote has expired by now
      expect(await svc.convert(trader, { quoteId: q.quoteId }, 'fx-t0546-crash', later)).toMatchObject({ status: 'settled' });
      expect((await transfers.get(t.id))!.state).toBe('settled');
      expect(await unreserved('fx-t0546-crash')).toBe(0);
      expect(await purseUsd()).toEqual({ available: before.available - 1_000n, holds: before.holds });
      // (b) the stale sweep settles it rather than failing it and returning the reserve.
      const q2 = await svc.quote(trader, usd10, 'fx-t0546-crash2-q', t0);
      await crashOnce();
      await expect(svc.convert(trader, { quoteId: q2.quoteId }, 'fx-t0546-crash2', t0)).rejects.toThrow('db down');
      transfers.apply = real;
      const swept = await svc.voidStale(new Date(t0.getTime() + STALE_CONVERSION_MS + 1));
      expect(swept.filter((x) => x.idempotencyKey === 'fx-t0546-crash2').map((x) => x.state)).toEqual(['settled']);
      expect(await unreserved('fx-t0546-crash2')).toBe(0);
      expect(await purseUsd()).toEqual({ available: before.available - 2_000n, holds: before.holds });
    });

    it('an outage keeps the amount reserved while the same key can still retry; the stale sweep returns it once', async () => {
      await ready();
      const { port, svc } = scripted();
      const before = await purseUsd();
      const q = await svc.quote(trader, usd10, 'fx-t0546-out-q', t0);
      port.mode = 'outage';
      await expect(svc.convert(trader, { quoteId: q.quoteId }, 'fx-t0546-out', t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      expect(await purseUsd()).toEqual({ available: before.available - 1_000n, holds: before.holds + 1_000n });
      const swept = await svc.voidStale(new Date(t0.getTime() + STALE_CONVERSION_MS + 1));
      expect(swept.map((x) => x.idempotencyKey)).toContain('fx-t0546-out');
      expect(await purseUsd()).toEqual(before);
      expect(await unreserved('fx-t0546-out')).toBe(1);
      expect((await svc.voidStale(new Date(t0.getTime() + 2 * STALE_CONVERSION_MS))).map((x) => x.idempotencyKey)).not.toContain('fx-t0546-out');
      expect(await unreserved('fx-t0546-out')).toBe(1);
    });
  });

  it('the sweep fails a conversion still submitted once its quote cannot be alive, and only then, once', async () => {
    // Two days on: finance holds the manual 3.70 rate again (the earlier one lapsed after 24 hours).
    const t0 = new Date(NOW.getTime() + 2 * 86_400_000);
    await holdManual(t0);
    const { port, svc } = scripted();
    const q = await svc.quote(member, usd10, 'fx-t0520-stale-q', t0);
    port.mode = 'outage';
    await expect(svc.convert(member, { quoteId: q.quoteId }, 'fx-t0520-stale', t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const id = (await app.services.transfers.byKey('fx-t0520-stale'))!.id;
    expect((await svc.voidStale(new Date(t0.getTime() + 60_000))).map((t) => t.id)).not.toContain(id);
    expect((await app.services.transfers.get(id))!.state).toBe('submitted');
    const swept = await svc.voidStale(new Date(t0.getTime() + STALE_CONVERSION_MS + 1_000));
    expect(swept.map((t) => t.id)).toContain(id);
    expect(await app.services.transfers.get(id)).toMatchObject({ state: 'failed', failureCode: 'QUOTE_EXPIRED' });
    expect((await svc.voidStale(new Date(t0.getTime() + STALE_CONVERSION_MS + 60_000))).map((t) => t.id)).not.toContain(id);
    expect(await journals('fx-t0520-stale')).toBe(0);
  });
});

describe('T-0522: quotes are rows, so any API instance converts them (TST-FX-001, ADR-014 decision 8)', () => {
  /** Another API process on the same database: nothing shared but Postgres. */
  const instance = () => {
    const s = app.services;
    return new FxService({ db, port: host.simulators.fx, rates: s.rates, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, plans: s.plans, flags: s.flags });
  };
  const usd10 = { from: { minor: '1000', currency: 'USD' }, to: 'ILS' };
  // Three days on: finance holds the manual 3.70 rate again (the earlier ones lapsed after 24 hours).
  const t0 = new Date(NOW.getTime() + 3 * 86_400_000);
  const at = (ms: number) => new Date(t0.getTime() + ms);
  beforeAll(async () => {
    await holdManual(t0);
  });

  it('a quote issued by one instance converts on another; the same key is the same quote and the same conversion on either', async () => {
    const [a, b] = [instance(), instance()];
    const q = await a.quote(member, usd10, 'fx-t0522-q', t0);
    expect(await b.quote(member, usd10, 'fx-t0522-q', at(1_000))).toEqual(q);
    const c = await b.convert(member, { quoteId: q.quoteId }, 'fx-t0522-c', at(5_000));
    expect(c).toEqual({ conversionId: expect.any(String), quoteId: q.quoteId, from: q.from, total: q.total, status: 'settled' });
    expect(await a.convert(member, { quoteId: q.quoteId }, 'fx-t0522-c', at(60_000))).toEqual(c);
  });

  it('an expired quote is refused QUOTE_EXPIRED on the other instance and creates nothing', async () => {
    const q = await instance().quote(member, usd10, 'fx-t0522-old-q', t0);
    await expect(instance().convert(member, { quoteId: q.quoteId }, 'fx-t0522-old', at(30_001))).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
    expect(await app.services.transfers.byKey('fx-t0522-old')).toBeUndefined();
  });

  it('a quote is spent once: a conversion under another key, on either instance, is refused and moves nothing', async () => {
    const [a, b] = [instance(), instance()];
    const q = await a.quote(member, usd10, 'fx-t0522-once-q', t0);
    await a.convert(member, { quoteId: q.quoteId }, 'fx-t0522-once', at(1_000));
    const usd = await purse('USD');
    await expect(b.convert(member, { quoteId: q.quoteId }, 'fx-t0522-twice', at(2_000))).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
    await expect(a.convert(member, { quoteId: q.quoteId }, 'fx-t0522-thrice', at(2_000))).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
    expect(await app.services.transfers.byKey('fx-t0522-twice')).toBeUndefined();
    expect(await purse('USD')).toBe(usd);
    expect((await db.query(`select spent_key from ops.fx_quote where id = $1`, [q.quoteId])).rows).toEqual([{ spent_key: 'fx-t0522-once' }]);
  });
});

describe('T-1196: the hedge leg on the router (TST-FX-006, TST-FX-007)', () => {
  type Call = { op: 'quote' | 'convert'; provider?: string | undefined; quoteId?: string; key?: string };
  /** A member of its own with a big purse; finance holds the club rate four days on. */
  let trader = '';
  const t0 = new Date(NOW.getTime() + 4 * 86_400_000);
  const at = (ms: number) => new Date(t0.getTime() + ms);
  const usd10 = { from: { minor: '1000', currency: 'USD' }, to: 'ILS' };
  beforeAll(async () => {
    await holdManual(t0);
    const s = app.services;
    trader = uuidv7(NOW);
    await s.accounts.provisionMember(trader);
    await s.ledger.post({
      idempotencyKey: `fund:t1196:${trader}`,
      kind: 'load',
      postings: [
        { accountId: await s.accounts.systemAccount('partner_settlement', 'USD'), currency: 'USD', amountMinor: 100_000_000n },
        { accountId: await s.accounts.memberAccount(trader, 'wallet', 'USD'), currency: 'USD', amountMinor: -100_000_000n },
      ],
    });
  });
  let envSeq = 0;

  /** Two simulators behind a router, each wrapped in a call log; their own clock (10 s vendor lifetime) so a test expires a vendor quote while the member's 30 s quote lives. */
  const env = (mode: 'primary_fallback' | 'exclusive' = 'primary_fallback') => {
    const clock = fixedClock(NOW.toISOString()) as AdvanceableClock;
    const log: Record<'a' | 'b', Call[]> = { a: [], b: [] };
    const hooks = { beforeConvert: undefined as undefined | ((call: Call) => void | Promise<void>), afterConvertStart: undefined as undefined | (() => Promise<void>) };
    const wrap = (sim: FxSimulator, calls: Call[]): FxPort => ({
      provider: sim.provider,
      quoteTtlMs: sim.quoteTtlMs,
      quote: async (input) => {
        calls.push({ op: 'quote', provider: input.provider });
        return sim.quote(input);
      },
      convert: async (quoteId, key) => {
        const call: Call = { op: 'convert', quoteId, key };
        calls.push(call);
        await hooks.beforeConvert?.(call);
        const r = sim.convert(quoteId, key);
        if (hooks.afterConvertStart) await hooks.afterConvertStart();
        return r;
      },
    });
    const a = new FxSimulator(clock, { provider: `prov-a-${++envSeq}`, quoteTtlMs: 10_000 });
    const b = new FxSimulator(clock, { provider: `prov-b-${envSeq}`, quoteTtlMs: 10_000 });
    const port = new FxRouter([wrap(a, log.a), wrap(b, log.b)], { mode });
    const s = app.services;
    const service = () => new FxService({ db, port, rates: s.rates, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, plans: s.plans, flags: s.flags });
    const filled = (sim: FxSimulator) => (sim as unknown as { filled: Map<string, unknown> }).filled.size;
    return { clock, a, b, log, hooks, service, svc: service(), filled };
  };
  /** The simulators' provider names carry a per-environment suffix (their vendor quote ids restart at 1, and ops.external_ref is unique per provider and id); tests compare the plain names. */
  const plain = (s: string) => s.replace(/-\d+(?=:|$)/, '');
  const attempts = async (key: string) => (await db.query<{ attempt: number; provider: string; external_id: string }>(`select a.attempt, a.provider, r.external_id from ops.fx_hedge_attempt a join ops.transfer t on t.id = a.transfer_id join ops.external_ref r on r.entity_type = 'fx_hedge_attempt' and r.entity_id = a.id where t.idempotency_key = $1 order by a.attempt`, [key])).rows.map((r) => ({ ...r, provider: plain(r.provider), external_id: plain(r.external_id) }));
  const meta = async (key: string) => (await db.query<{ metadata: Record<string, unknown> }>(`select metadata from ledger.journal where idempotency_key = $1`, [settleKey(key)])).rows[0]?.metadata;
  const metaOf = async (key: string) => {
    const m = await meta(key);
    return m && { ...m, fx_provider: plain(String(m['fx_provider'])) };
  };
  const journalCount = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [settleKey(key)])).rows[0]!.n;
  const unreserved = async (key: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [`${key}:unreserve`])).rows[0]!.n;
  const state = async (key: string) => (await app.services.transfers.byKey(key))!.state;

  it('an outage after the fill on A: the retry calls only A, replays its fill, and one journal names A, attempt 1', async () => {
    const e = env();
    e.a.setOutage({ convert: 'after-fill' });
    const q = await e.svc.quote(trader, usd10, 'h-rev-q', t0);
    await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h-rev', t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await state('h-rev')).toBe('submitted');
    expect(await attempts('h-rev')).toEqual([{ attempt: 1, provider: 'prov-a', external_id: expect.stringMatching(/^prov-a:/) }]);
    e.a.setOutage({ convert: false });
    expect(await e.svc.convert(trader, { quoteId: q.quoteId }, 'h-rev', at(5_000))).toMatchObject({ status: 'settled' });
    expect(e.log.b).toEqual([]);
    expect(e.log.a.filter((c) => c.op === 'quote')).toHaveLength(1);
    expect(e.log.a.filter((c) => c.op === 'convert').map((c) => c.key)).toEqual(['h-rev', 'h-rev']);
    expect(await journalCount('h-rev')).toBe(1);
    expect(await metaOf('h-rev')).toMatchObject({ fx_provider: 'prov-a', fx_hedge_attempt: 1 });
    expect(e.filled(e.a)).toBe(1);
    expect(e.filled(e.b)).toBe(0);
  });

  it('A down at quote and convert on the retry: PROVIDER_UNAVAILABLE, B untouched, nothing journals; past the member lock the retry voids and returns the reserve once', async () => {
    const e = env();
    e.a.setOutage({ convert: 'after-fill' });
    const q = await e.svc.quote(trader, usd10, 'h-down-q', t0);
    await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h-down', t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    e.a.setOutage({ quote: true });
    e.hooks.beforeConvert = () => {
      throw new FxError('PROVIDER_UNAVAILABLE', 'A is still down'); // a down provider answers no replay either
    };
    await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h-down', at(5_000))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(e.log.b).toEqual([]);
    expect(await journalCount('h-down')).toBe(0);
    expect(await state('h-down')).toBe('submitted');
    await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h-down', at(31_000))).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
    expect(await state('h-down')).toBe('failed');
    expect(await unreserved('h-down')).toBe(1);
    expect((await e.svc.voidStale(at(STALE_CONVERSION_MS + 60_000))).map((t) => t.idempotencyKey)).not.toContain('h-down');
    expect(await unreserved('h-down')).toBe(1);
    expect(e.log.b).toEqual([]);
  });

  it('A down at quote time on attempt 1: the vendor quote comes from B, attempt 1 names B, and the retry stays on B after A is back', async () => {
    const e = env();
    e.a.setOutage({ quote: true });
    e.b.setOutage({ convert: true });
    const q = await e.svc.quote(trader, usd10, 'h-bq-q', t0);
    await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h-bq', t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((await attempts('h-bq')).map((r) => [r.attempt, r.provider])).toEqual([[1, 'prov-b']]);
    e.a.setOutage({ quote: false });
    e.b.setOutage({ convert: false });
    const aBefore = e.log.a.length;
    expect(await e.svc.convert(trader, { quoteId: q.quoteId }, 'h-bq', at(5_000))).toMatchObject({ status: 'settled' });
    expect(e.log.a).toHaveLength(aBefore);
    expect(await metaOf('h-bq')).toMatchObject({ fx_provider: 'prov-b', fx_hedge_attempt: 1 });
    expect(e.filled(e.a)).toBe(0);
    expect(e.filled(e.b)).toBe(1);
  });

  it('persist before call: the attempt row exists when convert is called and stays after a transport error', async () => {
    const e = env();
    let seen: unknown[] = [];
    e.hooks.beforeConvert = async () => {
      seen = (await attempts('h-persist')).map((r) => r.attempt);
      throw new Error('socket hang up');
    };
    const q = await e.svc.quote(trader, usd10, 'h-persist-q', t0);
    await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h-persist', t0)).rejects.toThrow('socket hang up');
    expect(seen).toEqual([1]);
    expect(await attempts('h-persist')).toHaveLength(1);
    expect(await state('h-persist')).toBe('submitted');
    e.hooks.beforeConvert = undefined;
    expect(await e.svc.convert(trader, { quoteId: q.quoteId }, 'h-persist', at(1_000))).toMatchObject({ status: 'settled' });
    expect(await attempts('h-persist')).toHaveLength(1);
  });

  it('two retries of one key on two service instances record one attempt-1 row and one vendor conversion', async () => {
    const e = env();
    const [x, y] = [e.service(), e.service()];
    const q = await x.quote(trader, usd10, 'h-conc-q', t0);
    const [r1, r2] = await Promise.all([x.convert(trader, { quoteId: q.quoteId }, 'h-conc', t0), y.convert(trader, { quoteId: q.quoteId }, 'h-conc', t0)]);
    expect(r1).toEqual(r2);
    expect(await attempts('h-conc')).toHaveLength(1);
    expect(e.filled(e.a)).toBe(1);
    expect(await journalCount('h-conc')).toBe(1);
    expect(await state('h-conc')).toBe('settled');
  });

  it('an overlapping retry replays attempt 1 while it is in flight: no attempt 2, one conversion, one journal', async () => {
    const e = env();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let first = true;
    let entered!: () => void;
    const started = new Promise<void>((r) => (entered = r));
    e.hooks.afterConvertStart = async () => {
      if (!first) return;
      first = false;
      entered();
      await gate; // the first convert is held in flight at the vendor
    };
    const q = await e.svc.quote(trader, usd10, 'h-over-q', t0);
    const p1 = e.service().convert(trader, { quoteId: q.quoteId }, 'h-over', t0);
    await started;
    const r2 = await e.service().convert(trader, { quoteId: q.quoteId }, 'h-over', at(1_000)).then((v) => v, (err: unknown) => err);
    release();
    const r1 = await p1;
    expect(r1).toMatchObject({ status: 'settled' });
    if (r2 instanceof Error) expect(r2).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    else expect(r2).toEqual(r1);
    expect(await attempts('h-over')).toHaveLength(1);
    expect(e.filled(e.a)).toBe(1);
    expect(await journalCount('h-over')).toBe(1);
    expect(e.log.b).toEqual([]);
  });

  it('UNKNOWN_QUOTE from the issuer on attempt 1 leaves the conversion submitted and reserved; the next retry replays attempt 1 under the conversion key', async () => {
    const e = env();
    let thrown = false;
    e.hooks.beforeConvert = () => {
      if (!thrown) {
        thrown = true;
        throw new FxError('UNKNOWN_QUOTE', 'the vendor lost it');
      }
    };
    const q = await e.svc.quote(trader, usd10, 'h-unk-q', t0);
    await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h-unk', t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await state('h-unk')).toBe('submitted');
    expect(await unreserved('h-unk')).toBe(0);
    expect(await attempts('h-unk')).toHaveLength(1);
    expect(await e.svc.convert(trader, { quoteId: q.quoteId }, 'h-unk', at(1_000))).toMatchObject({ status: 'settled' });
    const converts = e.log.a.filter((c) => c.op === 'convert');
    expect(converts.map((c) => c.key)).toEqual(['h-unk', 'h-unk']);
    expect(converts[1]!.quoteId).toBe(converts[0]!.quoteId);
    expect(e.log.a.filter((c) => c.op === 'quote')).toHaveLength(1);
  });

  it('a QUOTE_EXPIRED on attempt 1 asks one pinned re-quote on the same provider, converts it under {key}:hedge:2 and settles with attempt 2', async () => {
    const e = env();
    let n = 0;
    e.hooks.beforeConvert = () => {
      if (n++ === 0) e.clock.advance(11_000); // the vendor's 10 s lifetime passes between quote and convert; the member's 30 s lock lives
    };
    const q = await e.svc.quote(trader, usd10, 'h-exp-q', t0);
    expect(await e.svc.convert(trader, { quoteId: q.quoteId }, 'h-exp', at(11_000))).toMatchObject({ status: 'settled' });
    expect(e.log.a.filter((c) => c.op === 'quote').map((c) => c.provider && plain(c.provider))).toEqual([undefined, 'prov-a']);
    expect(e.log.a.filter((c) => c.op === 'convert').map((c) => c.key)).toEqual(['h-exp', 'h-exp:hedge:2']);
    expect(e.log.b).toEqual([]);
    expect((await attempts('h-exp')).map((r) => [r.attempt, r.provider])).toEqual([[1, 'prov-a'], [2, 'prov-a']]);
    expect(await metaOf('h-exp')).toMatchObject({ fx_provider: 'prov-a', fx_hedge_attempt: 2 });
    expect(e.filled(e.a)).toBe(1);
  });

  it('a second QUOTE_EXPIRED voids with no third vendor quote and returns the reserve once', async () => {
    const e = env();
    e.hooks.beforeConvert = () => e.clock.advance(11_000);
    const q = await e.svc.quote(trader, usd10, 'h-exp2-q', t0);
    await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h-exp2', at(1_000))).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
    expect(e.log.a.filter((c) => c.op === 'quote')).toHaveLength(2);
    expect(await attempts('h-exp2')).toHaveLength(2);
    expect(await state('h-exp2')).toBe('failed');
    expect(await unreserved('h-exp2')).toBe(1);
    await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h-exp2', at(2_000))).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
    expect(e.log.a.filter((c) => c.op === 'quote')).toHaveLength(2);
    expect(e.log.b).toEqual([]);
  });

  it('a pinned re-quote whose provider is down leaves the conversion submitted; B is never called, and the retry replays the same attempt', async () => {
    const e = env();
    let n = 0;
    e.hooks.beforeConvert = () => {
      if (n++ === 0) {
        e.clock.advance(11_000);
        e.a.setOutage({ quote: true });
      }
    };
    const q = await e.svc.quote(trader, usd10, 'h-pin-q', t0);
    await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h-pin', at(1_000))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await state('h-pin')).toBe('submitted');
    expect(await attempts('h-pin')).toHaveLength(1);
    expect(e.log.b).toEqual([]);
    e.a.setOutage({ quote: false });
    expect(await e.svc.convert(trader, { quoteId: q.quoteId }, 'h-pin', at(2_000))).toMatchObject({ status: 'settled' });
    expect(e.log.b).toEqual([]);
    expect(await metaOf('h-pin')).toMatchObject({ fx_provider: 'prov-a', fx_hedge_attempt: 2 });
  });

  it('with attempts 1 and 2 recorded and attempt 2 failing PROVIDER_UNAVAILABLE, the retry replays attempt 2 under {key}:hedge:2 and never attempt 1 again', async () => {
    const e = env();
    let n = 0;
    e.hooks.beforeConvert = (call) => {
      if (n++ === 0) e.clock.advance(11_000);
      else if (call.key === 'h-high:hedge:2' && n === 2) throw new FxError('PROVIDER_UNAVAILABLE', 'attempt 2 outage');
    };
    const q = await e.svc.quote(trader, usd10, 'h-high-q', t0);
    await expect(e.svc.convert(trader, { quoteId: q.quoteId }, 'h-high', at(1_000))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((await attempts('h-high')).map((r) => r.attempt)).toEqual([1, 2]);
    expect(await e.svc.convert(trader, { quoteId: q.quoteId }, 'h-high', at(2_000))).toMatchObject({ status: 'settled' });
    expect(e.log.a.filter((c) => c.op === 'convert').map((c) => c.key)).toEqual(['h-high', 'h-high:hedge:2', 'h-high:hedge:2']);
    expect(e.log.a.filter((c) => c.op === 'quote')).toHaveLength(2);
    expect(await metaOf('h-high')).toMatchObject({ fx_hedge_attempt: 2 });
  });

  describe('a racing submit (another retry of the key got there first)', () => {
    /** The transfer exists as `created`; the first `submit` this service makes loses the race: `winner` runs as the other request, then submit throws. */
    const race = async (key: string, winner: (id: string) => Promise<void>) => {
      const e = env();
      const q = await e.svc.quote(trader, usd10, `${key}-q`, t0);
      const transfers = app.services.transfers;
      const t = await transfers.create({ idempotencyKey: key, kind: 'fx', fromPartyId: trader, toPartyId: trader, amount: money(1_000n, 'USD') }, t0);
      const real = transfers.apply.bind(transfers);
      transfers.apply = async (id, event, at2, extra) => {
        if (event === 'submit') {
          transfers.apply = real;
          await real(id, 'submit', at2);
          await winner(id);
          throw new Error('lost the race');
        }
        return real(id, event, at2, extra);
      };
      try {
        return { e, q, t, result: await e.svc.convert(trader, { quoteId: q.quoteId }, key, at(1_000)).then((v) => v, (err: unknown) => err) };
      } finally {
        transfers.apply = real;
      }
    };
    const untouched = (e: ReturnType<typeof env>) => {
      expect(e.log.a).toEqual([]);
      expect(e.log.b).toEqual([]);
    };

    it('the other request voided it: the loser answers as a failed replay, asks no vendor, and journals nothing', async () => {
      const { e, result } = await race('h-race-failed', async (id) => {
        await app.services.transfers.apply(id, 'fail', at(500), { failureCode: 'UNSUPPORTED_PAIR', reason: 'vendor refused' });
      });
      expect(result).toMatchObject({ code: 'VALIDATION_FAILED' });
      untouched(e);
      expect(await journalCount('h-race-failed')).toBe(0);
      expect(await attempts('h-race-failed')).toEqual([]);
      expect(await state('h-race-failed')).toBe('failed');
    });

    it('the other request settled it: the loser answers the settled view and calls no vendor', async () => {
      const s = app.services;
      const { e, q, result } = await race('h-race-settled', async (id) => {
        const wallet = await s.accounts.memberAccount(trader, 'wallet', 'USD');
        const pending = await s.accounts.memberAccount(trader, 'pending', 'USD');
        const j = await s.ledger.post({
          idempotencyKey: settleKey('h-race-settled'),
          kind: 'fx',
          transferId: id,
          effectiveAt: at(500),
          postings: [
            { accountId: wallet, currency: 'USD', amountMinor: 1_000n },
            { accountId: pending, currency: 'USD', amountMinor: -1_000n },
          ],
          metadata: { conversionId: 'fxc_other', quoteId: 'cq-other', from: { minor: '1000', currency: 'USD' }, total: { minor: '3672', currency: 'ILS' } },
        });
        await s.transfers.apply(id, 'settle', at(500), { journalId: j.id });
      });
      expect(result).toMatchObject({ conversionId: 'fxc_other', status: 'settled' });
      expect(q.quoteId).toBeDefined();
      untouched(e);
      expect(await journalCount('h-race-settled')).toBe(1);
    });

    it('the other request only submitted it: the loser carries on and settles once', async () => {
      const { e, result } = await race('h-race-submitted', async () => {});
      expect(result).toMatchObject({ status: 'settled' });
      expect(e.log.a.filter((c) => c.op === 'convert')).toHaveLength(1);
      expect(await journalCount('h-race-submitted')).toBe(1);
      expect(await state('h-race-submitted')).toBe('settled');
    });
  });

  it('every provider down and no valid club rate: the member quote is still refused PROVIDER_UNAVAILABLE (REQ-FX-004)', async () => {
    const e = env();
    e.a.setOutage({ quote: true });
    e.b.setOutage({ quote: true });
    await expect(e.svc.quote(trader, usd10, 'h-norate-q', new Date(t0.getTime() + 3 * 86_400_000))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(e.log.a).toEqual([]);
    expect(e.log.b).toEqual([]);
  });

  it('grants: club_app may select and insert on ops.fx_hedge_attempt, is refused update and delete, and a second attempt 1 for one transfer is refused', async () => {
    const transfer = (await app.services.transfers.byKey('h-rev'))!;
    const id = uuidv7(t0);
    expect((await db.asRole('club_app', (c) => c.query(`select id from ops.fx_hedge_attempt where transfer_id = $1`, [transfer.id]))).rowCount).toBe(1);
    await expect(db.asRole('club_app', (c) => c.query(`insert into ops.fx_hedge_attempt (id, transfer_id, attempt, provider, created_at) values ($1, $2, 1, 'prov-a', now())`, [id, transfer.id]))).rejects.toMatchObject({ code: '23505' });
    await db.asRole('club_app', (c) => c.query(`insert into ops.fx_hedge_attempt (id, transfer_id, attempt, provider, created_at) values ($1, $2, 2, 'prov-a', now())`, [id, transfer.id]));
    await expect(db.asRole('club_app', (c) => c.query(`insert into ops.fx_hedge_attempt (id, transfer_id, attempt, provider, created_at) values ($1, $2, 3, 'prov-a', now())`, [uuidv7(t0), transfer.id]))).rejects.toMatchObject({ code: '23514' });
    await expect(db.asRole('club_app', (c) => c.query(`update ops.fx_hedge_attempt set provider = 'x' where id = $1`, [id]))).rejects.toMatchObject({ code: '42501' });
    await expect(db.asRole('club_app', (c) => c.query(`delete from ops.fx_hedge_attempt where id = $1`, [id]))).rejects.toMatchObject({ code: '42501' });
  });
});

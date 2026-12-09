// T-1351 (REQ-LED-004, REQ-WAL-005): the refusal of a load for a closed member reconciles. The vendor charged the payer and refunded them; our
// side is the suspense journal on the load (`partner_settlement` +amount) and the release journal on the refund transfer (`partner_settlement`
// -amount), so `ReconJob` matches both rows by the vendor's ids with no `missing_journal` break, and the books still balance.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, Secret } from '@zuz/domain';
import { createPiiCipher } from '@zuz/api/crypto/pii';
import { PostgresIdentityRepository } from '@zuz/api/auth/pg-repository';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { createApp, type App } from '@zuz/api/app';
import { generateSigningKey } from '@zuz/api/auth/tokens';
import { StaticFlags } from '@zuz/api/billing/capabilities';
import { createRegistry } from '@zuz/api/registry';
import { closedKey } from '@zuz/api/wallet/load-closed';
import { fixedClock, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type FundingPort, type FundingStatementPort } from '@zuz/ports';
import { ReconJob } from './recon.ts';
import { FundingStatementSource } from './statement-source.ts';

const DAY1 = new Date('2026-11-02T09:00:00Z');
const DAY2 = new Date('2026-11-03T09:00:00Z');
let db: TestDatabase;
let app: App;
let funding: FundingPort & FundingStatementPort;
let clock: AdvanceableClock;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

async function registerMember(phone: string): Promise<string> {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Dana' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Dana', response: await device.register(r1.options!) });
  return (await s.tokens.verifyAccess(r2.tokens!.accessToken)).partyId;
}

beforeAll(async () => {
  db = await createTestDatabase();
  clock = fixedClock(DAY1.toISOString()) as AdvanceableClock;
  const { registry, simulators } = createRegistry('sim', clock);
  funding = simulators.simulators.funding;
  app = createApp({ db, registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => DAY1, flags: new StaticFlags(undefined, { 'wallet.enabled': true }), pii, identity: new PostgresIdentityRepository(db, pii) });
}, 60_000);
afterAll(async () => db.close());

describe('ReconJob over a load refused for a closed member (T-1351)', () => {
  it('matches the vendor charge and the vendor refund, each on its business day, with no break; the balance proof passes', async () => {
    const party = await registerMember('+12125550751');
    const loads = app.services.loads;
    const input = { payerPartyId: party, memberPartyId: party, method: 'card' as const, amount: money(3_300n, 'USD'), paymentMethodId: 'pm_ok' };
    // Day 1: the vendor charges the card; our load is pulled and linked, the answer not applied; the member closes.
    const t0 = await loads.begin(input, 'recon-closed-load-1', DAY1);
    const t = await loads.submit(t0, DAY1);
    const vendor = await loads.pull(input, 'recon-closed-load-1');
    await loads.link(t, vendor);
    expect((await app.services.closure.close(party, DAY1)).state).toBe('closed');
    // Day 2: the answer is applied after the closure; the refund goes out and is confirmed.
    clock.advance(24 * 3_600_000);
    await loads.applyVendorLoad(vendor.loadId, DAY2);
    expect((await app.services.transfers.get(t.id))!).toMatchObject({ state: 'failed', failureCode: 'MEMBER_CLOSED' });
    expect((await db.query(`select 1 from ledger.journal where idempotency_key = $1`, [closedKey('recon-closed-load-1')])).rowCount).toBe(1);

    const source = new FundingStatementSource({ provider: 'simulator', port: funding });
    const day1 = await source.fetch('simulator', '2026-11-02');
    const day2 = await source.fetch('simulator', '2026-11-03');
    expect([...day1, ...day2].map((x) => x.type).sort()).toEqual(['charge', 'refund']);
    const job = (txns: Awaited<ReturnType<typeof source.fetch>>, at: string) => new ReconJob(db, { fetch: async () => txns }, () => new Date(at));
    // The statement holding both rows: two matches, nothing missing on either side.
    const both = await job([...day1, ...day2], '2026-11-04T03:30:00Z').run('simulator', '2026-11-04', '2026-11-03');
    expect(both).toMatchObject({ matched: 2, breaks: [] });
    // The charge on its own day (the statement names it, so the later booking date does not matter). The refund's day alone is not asserted:
    // the suspense journal carries the day the refusal was applied, so that day's window also holds the charge, which only day 1's statement shows.
    expect(await job(day1, '2026-11-03T03:30:00Z').run('simulator', '2026-11-03', '2026-11-02')).toMatchObject({ matched: 1, breaks: [] });
    expect((await db.query(`select 1 from ops.case where kind = 'recon_break'`)).rowCount).toBe(0);

    // The books: every currency totals zero, and the cached balances equal the postings.
    for (const [currency, total] of await app.services.ledger.totals()) expect(total, `total for ${currency}`).toBe(0n);
    const drift = await db.query(`select b.account_id from ops.account_balance b join (select account_id, coalesce(sum(amount_minor), 0) as s from ledger.posting group by account_id) s using (account_id) where b.balance_minor <> s.s`);
    expect(drift.rows).toEqual([]);
  });
});

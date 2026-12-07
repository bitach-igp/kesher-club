import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { fixedClock, type AdvanceableClock } from './base.ts';
import { fxContract } from './fx.contract.ts';
import { FxSimulator } from './fx.simulator.ts';
import { applyRate, RATE_SCALE } from './fx.ts';

fxContract('simulator', () => new FxSimulator(), {
  expireQuotes: async (port) => (port as FxSimulator & { clock: AdvanceableClock }).clock.advance(30_001),
  now: (port) => (port as FxSimulator).clock.now(),
  outageAmountMinor: 999_999n,
});

fxContract('simulator (10 s lifetime)', () => new FxSimulator(fixedClock(), { provider: 'currencycloud', quoteTtlMs: 10_000 }), {
  expireQuotes: async (port) => (port as FxSimulator & { clock: AdvanceableClock }).clock.advance(10_001),
  now: (port) => (port as FxSimulator).clock.now(),
  outageAmountMinor: 999_999n,
});

const usd = (minor: bigint) => ({ minor, currency: 'USD' as const });

describe('FxSimulator provider configuration (TST-FX-005)', () => {
  it('defaults to provider "simulator" with a 30 s lifetime', async () => {
    const clock = fixedClock() as AdvanceableClock;
    const q = await new FxSimulator(clock).quote({ from: usd(100n), to: 'ILS', markupBps: 0n });
    expect(q.provider).toBe('simulator');
    expect(Date.parse(q.expiresAt) - clock.now().getTime()).toBe(30_000);
  });

  it('a named provider with its own lifetime quotes and converts as before', async () => {
    const clock = fixedClock() as AdvanceableClock;
    const sim = new FxSimulator(clock, { provider: 'currencycloud', quoteTtlMs: 10_000 });
    const q = await sim.quote({ from: usd(10_000n), to: 'ILS', markupBps: 0n });
    expect(q.provider).toBe('currencycloud');
    expect(Date.parse(q.expiresAt) - clock.now().getTime()).toBe(10_000);
    expect(sim.quoteTtlMs).toBe(10_000);
    const c = await sim.convert(q.quoteId, 'key-cc-0001');
    expect(c).toMatchObject({ provider: 'currencycloud', status: 'settled', total: { minor: 37_100n } });
  });

  it('two simulators with different mids return different rates for one input', async () => {
    const a = new FxSimulator(fixedClock(), { provider: 'crowded-ils' });
    const b = new FxSimulator(fixedClock(), { provider: 'currencycloud', mids: { 'USD>ILS': 3_650_000n, 'ILS>USD': 273_972n } });
    const input = { from: usd(10_000n), to: 'ILS' as const, markupBps: 0n };
    const [qa, qb] = [await a.quote(input), await b.quote(input)];
    expect(qa.rateScaled).toBe(3_710_000n);
    expect(qb.rateScaled).toBe(3_650_000n);
  });

  it('a quote pinned to another provider is PROVIDER_UNAVAILABLE and creates nothing', async () => {
    const sim = new FxSimulator(fixedClock(), { provider: 'currencycloud' });
    await expect(sim.quote({ from: usd(100n), to: 'ILS', markupBps: 0n, provider: 'crowded-ils' })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await expect(sim.quote({ from: usd(100n), to: 'ILS', markupBps: 0n, provider: 'currencycloud' })).resolves.toMatchObject({ quoteId: 'fxq_000001' });
  });

  it('setOutage({ quote: true }) fails quotes without creating one; clearing restores service', async () => {
    const sim = new FxSimulator(fixedClock());
    sim.setOutage({ quote: true });
    await expect(sim.quote({ from: usd(100n), to: 'ILS', markupBps: 0n })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    sim.setOutage({ quote: false });
    const q = await sim.quote({ from: usd(100n), to: 'ILS', markupBps: 0n });
    expect(q.quoteId).toBe('fxq_000001');
  });

  it('setOutage({ convert: true }) fails every amount and keeps the quote for a later retry', async () => {
    const sim = new FxSimulator(fixedClock());
    const q = await sim.quote({ from: usd(100n), to: 'ILS', markupBps: 0n });
    sim.setOutage({ convert: true });
    await expect(sim.convert(q.quoteId, 'key-out-0001')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    sim.setOutage({ convert: false });
    await expect(sim.convert(q.quoteId, 'key-out-0001')).resolves.toMatchObject({ status: 'settled' });
  });
});

describe('FxSimulator conversion replay and expiry (TST-FX-006)', () => {
  it('at second 11 of a 10 s lifetime a fresh key is QUOTE_EXPIRED; key K filled at 5 s replays at 60 s', async () => {
    const clock = fixedClock() as AdvanceableClock;
    const sim = new FxSimulator(clock, { provider: 'currencycloud', quoteTtlMs: 10_000 });
    const q1 = await sim.quote({ from: usd(100n), to: 'ILS', markupBps: 0n });
    const q2 = await sim.quote({ from: usd(100n), to: 'ILS', markupBps: 0n });
    clock.advance(5_000);
    const filled = await sim.convert(q1.quoteId, 'key-K-00001');
    clock.advance(55_000);
    await expect(sim.convert(q1.quoteId, 'key-K-00001')).resolves.toEqual(filled);
    await expect(sim.convert(q2.quoteId, 'key-fresh-01')).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
  });

  it('after-fill outage: the conversion is stored, the call answers PROVIDER_UNAVAILABLE, a replay returns the fill', async () => {
    const sim = new FxSimulator(fixedClock());
    const q = await sim.quote({ from: usd(100n), to: 'ILS', markupBps: 0n });
    sim.setOutage({ convert: 'after-fill' });
    await expect(sim.convert(q.quoteId, 'key-af-0001')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    sim.setOutage({ convert: false });
    const replay = await sim.convert(q.quoteId, 'key-af-0001');
    expect(replay).toMatchObject({ status: 'settled', quoteId: q.quoteId });
    await expect(sim.convert(q.quoteId, 'key-af-0001')).resolves.toEqual(replay);
  });

  it('a same-key call during the fill awaits it; if the fill is stored and the call fails both answer PROVIDER_UNAVAILABLE and the conversion id advanced once', async () => {
    const sim = new FxSimulator(fixedClock());
    const q = await sim.quote({ from: usd(100n), to: 'ILS', markupBps: 0n });
    const q2 = await sim.quote({ from: usd(100n), to: 'ILS', markupBps: 0n });
    sim.setOutage({ convert: 'after-fill' });
    const both = await Promise.allSettled([sim.convert(q.quoteId, 'key-if-0001'), sim.convert(q.quoteId, 'key-if-0001')]);
    for (const r of both) expect(r).toMatchObject({ status: 'rejected', reason: { code: 'PROVIDER_UNAVAILABLE' } });
    sim.setOutage({ convert: false });
    await expect(sim.convert(q.quoteId, 'key-if-0001')).resolves.toMatchObject({ conversionId: 'fxc_000001', status: 'settled' });
    await expect(sim.convert(q2.quoteId, 'key-if-0002')).resolves.toMatchObject({ conversionId: 'fxc_000002' });
  });

  it('a failed call leaves no promise behind: with convert outage both same-key calls fail and a later replay runs again', async () => {
    const sim = new FxSimulator(fixedClock());
    const q = await sim.quote({ from: usd(100n), to: 'ILS', markupBps: 0n });
    sim.setOutage({ convert: true });
    const both = await Promise.allSettled([sim.convert(q.quoteId, 'key-if-0003'), sim.convert(q.quoteId, 'key-if-0003')]);
    for (const r of both) expect(r).toMatchObject({ status: 'rejected', reason: { code: 'PROVIDER_UNAVAILABLE' } });
    sim.setOutage({ convert: false });
    await expect(sim.convert(q.quoteId, 'key-if-0003')).resolves.toMatchObject({ status: 'settled' });
  });
});

describe('fixed-point FX arithmetic', () => {
  it('never drifts by more than one minor unit from the exact rational value', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 1n, max: 10n ** 12n }), fc.bigInt({ min: 1n, max: 10n ** 8n }), (minor, rate) => {
        const exact2 = (minor * rate * 2n) / RATE_SCALE; // 2× to detect half-up
        const got = applyRate(minor, rate);
        expect(got * 2n - exact2 <= 1n && got * 2n - exact2 >= -1n).toBe(true);
      }),
    );
  });

  it('a 30 s lock expires exactly after 30 s, not before', async () => {
    const clock = fixedClock() as AdvanceableClock;
    const sim = new FxSimulator(clock);
    const q = await sim.quote({ from: { minor: 100n, currency: 'USD' }, to: 'ILS', markupBps: 0n });
    clock.advance(30_000);
    await expect(sim.convert(q.quoteId, 'k')).resolves.toMatchObject({ status: 'settled' });
  });
});

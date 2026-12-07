import { describe, expect, it } from 'vitest';
import { money, type Currency, type Money } from '@zuz/domain';
import { fixedClock, type AdvanceableClock } from './base.ts';
import { FxSimulator } from './fx.simulator.ts';
import type { FxConversion, FxPort, FxQuote } from './fx.ts';
import { FxRouter } from './fx-router.ts';

/** A simulator that counts the calls it receives. */
class Counted implements FxPort {
  quotes = 0;
  converts = 0;
  readonly sim: FxSimulator;
  constructor(sim: FxSimulator) {
    this.sim = sim;
  }
  get provider(): string {
    return this.sim.provider;
  }
  quote(input: { from: Money; to: Currency; markupBps: bigint; provider?: string }): Promise<FxQuote> {
    this.quotes += 1;
    return this.sim.quote(input);
  }
  convert(quoteId: string, key: string): Promise<FxConversion> {
    this.converts += 1;
    return this.sim.convert(quoteId, key);
  }
}

const heldQuotes = (sim: FxSimulator): number => (sim as unknown as { quotes: Map<string, unknown> }).quotes.size;

function setup(mode: 'primary_fallback' | 'exclusive' = 'primary_fallback') {
  const clock = fixedClock() as AdvanceableClock;
  const a = new Counted(new FxSimulator(clock, { provider: 'alpha' }));
  const b = new Counted(new FxSimulator(clock, { provider: 'beta', mids: { 'USD>ILS': 3_800_000n, 'ILS>USD': 263_157n } }));
  const router = new FxRouter(mode === 'exclusive' ? [a] : [a, b], { mode });
  return { clock, a, b, router };
}

const usd = (minor: bigint) => money(minor, 'USD');
const input = { from: usd(10_000n), to: 'ILS' as const, markupBps: 0n };

describe('FxRouter quoting (TST-FX-005, TST-FX-007)', () => {
  it('the primary prices the quote and the id is <provider>:<vendor id>', async () => {
    const { router, a, b } = setup();
    const q = await router.quote(input);
    expect(q.provider).toBe('alpha');
    expect(q.quoteId.startsWith('alpha:')).toBe(true);
    expect(q.rateScaled).toBe(3_710_000n);
    expect(b.quotes).toBe(0);
    expect(a.quotes).toBe(1);
  });

  it('a quote-time outage on the primary falls back, and the quote names the secondary', async () => {
    const { router, a, b } = setup();
    a.sim.setOutage({ quote: true });
    const q = await router.quote(input);
    expect(q.provider).toBe('beta');
    expect(q.quoteId.startsWith('beta:')).toBe(true);
    expect(q.rateScaled).toBe(3_800_000n);
    expect(b.quotes).toBe(1);
  });

  it('VALIDATION_FAILED and UNSUPPORTED_PAIR are real answers and are not retried elsewhere', async () => {
    const { router, b } = setup();
    await expect(router.quote({ ...input, from: usd(0n) })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(router.quote({ ...input, to: 'USD' })).rejects.toMatchObject({ code: 'UNSUPPORTED_PAIR' });
    expect(b.quotes).toBe(0);
  });

  it('every provider down: PROVIDER_UNAVAILABLE with fixed text and no quote left behind', async () => {
    const { router, a, b } = setup();
    a.sim.setOutage({ quote: true });
    b.sim.setOutage({ quote: true });
    const first = await router.quote(input).then(() => undefined, (e: Error) => e);
    const second = await router.quote(input).then(() => undefined, (e: Error) => e);
    expect(first).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(second?.message).toBe(first?.message);
    expect(heldQuotes(a.sim)).toBe(0);
    expect(heldQuotes(b.sim)).toBe(0);
  });

  it('a pinned quote asks that provider only and never falls back', async () => {
    const { router, a, b } = setup();
    const q = await router.quote({ ...input, provider: 'beta' });
    expect(q.provider).toBe('beta');
    expect(a.quotes).toBe(0);
    b.sim.setOutage({ quote: true });
    await expect(router.quote({ ...input, provider: 'beta' })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await expect(router.quote({ ...input, provider: 'gamma' })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(a.quotes).toBe(0);
  });

  it('exclusive: the one provider prices, and its outage is PROVIDER_UNAVAILABLE', async () => {
    const { router, a } = setup('exclusive');
    expect((await router.quote(input)).provider).toBe('alpha');
    a.sim.setOutage({ quote: true });
    await expect(router.quote(input)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });
});

describe('FxRouter conversion goes to the issuer (TST-FX-006)', () => {
  it('converts on the issuing provider with no router state: a second router instance can convert', async () => {
    const { router, a, b } = setup();
    a.sim.setOutage({ quote: true });
    const q = await router.quote(input);
    const other = new FxRouter([a, b], { mode: 'primary_fallback' });
    const c = await other.convert(q.quoteId, 'key-issuer-1');
    expect(c).toMatchObject({ provider: 'beta', status: 'settled', quoteId: q.quoteId });
    expect(c.total).toEqual(q.total);
    expect(a.converts).toBe(0);
  });

  it('two providers quotes are never mixed: each fills at its own rate on its own provider', async () => {
    const { router, a, b } = setup();
    const qa = await router.quote(input);
    const qb = await router.quote({ ...input, provider: 'beta' });
    const ca = await router.convert(qa.quoteId, 'key-mix-a-1');
    const cb = await router.convert(qb.quoteId, 'key-mix-b-1');
    expect([ca.provider, cb.provider]).toEqual(['alpha', 'beta']);
    expect(ca.total.minor).toBe(37_100n);
    expect(cb.total.minor).toBe(38_000n);
    expect([a.converts, b.converts]).toEqual([1, 1]);
  });

  it('a well-formed id whose provider is not configured is PROVIDER_UNAVAILABLE, not UNKNOWN_QUOTE', async () => {
    const { router, a, b } = setup();
    await expect(router.convert('gamma:fxq-1', 'key-unconf-1')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(a.converts + b.converts).toBe(0);
  });

  it('an id with no prefix is UNKNOWN_QUOTE', async () => {
    const { router, a, b } = setup();
    await expect(router.convert('fxq-1', 'key-nopref-1')).rejects.toMatchObject({ code: 'UNKNOWN_QUOTE' });
    await expect(router.convert(':fxq-1', 'key-nopref-2')).rejects.toMatchObject({ code: 'UNKNOWN_QUOTE' });
    expect(a.converts + b.converts).toBe(0);
  });

  it('an unknown vendor id on a configured provider is answered by that provider', async () => {
    const { router } = setup();
    await expect(router.convert('alpha:nope', 'key-unk-0001')).rejects.toMatchObject({ code: 'UNKNOWN_QUOTE' });
  });

  it('does not judge expiry itself: the issuer is asked and refuses with QUOTE_EXPIRED', async () => {
    const { router, a, clock } = setup();
    const q = await router.quote(input);
    clock.advance(30_001);
    await expect(router.convert(q.quoteId, 'key-exp-0001')).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
    expect(a.converts).toBe(1);
  });

  it('a fill made during an ambiguous outage is replayed after the expiry, from the issuer', async () => {
    const { router, a, b, clock } = setup();
    const q = await router.quote(input);
    a.sim.setOutage({ convert: 'after-fill' });
    await expect(router.convert(q.quoteId, 'key-amb-0001')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    a.sim.setOutage({ convert: false });
    clock.advance(60_000);
    const c = await router.convert(q.quoteId, 'key-amb-0001');
    expect(c).toMatchObject({ status: 'settled', provider: 'alpha' });
    expect(await router.convert(q.quoteId, 'key-amb-0001')).toEqual(c);
    expect(b.converts).toBe(0);
  });
});

describe('FxRouter idempotency across fallback (TST-FX-007)', () => {
  it('a convert-time outage is never retried on another provider; the same key retries the issuer', async () => {
    const { router, a, b } = setup();
    const q = await router.quote(input);
    a.sim.setOutage({ convert: true });
    await expect(router.convert(q.quoteId, 'key-ret-0001')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await expect(router.convert(q.quoteId, 'key-ret-0001')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(b.converts).toBe(0);
    expect(b.quotes).toBe(0);
    a.sim.setOutage({ convert: false });
    const c = await router.convert(q.quoteId, 'key-ret-0001');
    expect(c.provider).toBe('alpha');
    expect(a.converts).toBe(3);
    expect(b.converts).toBe(0);
  });

  it('a quote issued on the fallback stays there even after the primary recovers', async () => {
    const { router, a, b } = setup();
    a.sim.setOutage({ quote: true });
    const q = await router.quote(input);
    a.sim.setOutage({ quote: false });
    const c = await router.convert(q.quoteId, 'key-stay-0001');
    expect(c.provider).toBe('beta');
    expect(await router.convert(q.quoteId, 'key-stay-0001')).toEqual(c);
    expect(a.converts).toBe(0);
    expect(b.converts).toBe(2);
  });

  it('concurrent converts under one key fill once', async () => {
    const { router } = setup();
    const q = await router.quote(input);
    const [x, y] = await Promise.all([router.convert(q.quoteId, 'key-conc-0001'), router.convert(q.quoteId, 'key-conc-0001')]);
    expect(y.conversionId).toBe(x.conversionId);
  });

  it('one key presented with a second quote of the same provider is VALIDATION_FAILED, not the first fill', async () => {
    const { router } = setup();
    const q1 = await router.quote(input);
    const q2 = await router.quote({ ...input, from: usd(20_000n) });
    await router.convert(q1.quoteId, 'key-two-0001');
    await expect(router.convert(q2.quoteId, 'key-two-0001')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });
});

describe('FxRouter construction fails on boot', () => {
  const sim = (provider: string) => new FxSimulator(fixedClock(), { provider });
  it('rejects an empty list, a duplicate name, a colon in a name and a nameless provider', () => {
    expect(() => new FxRouter([], { mode: 'primary_fallback' })).toThrow();
    expect(() => new FxRouter([sim('a'), sim('a')], { mode: 'primary_fallback' })).toThrow(/duplicate/i);
    expect(() => new FxRouter([sim('a:b')], { mode: 'primary_fallback' })).toThrow(/:/);
    expect(() => new FxRouter([sim('')], { mode: 'primary_fallback' })).toThrow();
    const x = sim('x');
    expect(() => new FxRouter([{ quote: x.quote.bind(x), convert: x.convert.bind(x) }], { mode: 'primary_fallback' })).toThrow();
  });
  it('rejects exclusive with other than exactly one provider', () => {
    expect(() => new FxRouter([sim('a'), sim('b')], { mode: 'exclusive' })).toThrow(/exactly one/i);
    expect(() => new FxRouter([], { mode: 'exclusive' })).toThrow();
    expect(() => new FxRouter([sim('a')], { mode: 'exclusive' })).not.toThrow();
  });
});

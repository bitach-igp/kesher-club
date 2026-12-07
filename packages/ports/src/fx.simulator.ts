// FxPort simulator: configurable provider name, mids and quote lifetime; defaults are a fixed mid rate
// (3.71 ILS per USD), a 30 s quote lock and provider "simulator". Outages: setOutage(). Fixture: a quote
// whose `from` amount is exactly 999_999 minor units fails at convert with PROVIDER_UNAVAILABLE.
import { applyBps, money, sub } from '@zuz/domain';
import type { Currency, Money } from '@zuz/domain';
import { addMs, type Clock, fixedClock, Sequence } from './base.ts';
import { applyRate, FxError, type FxConversion, type FxPort, type FxQuote, RATE_SCALE } from './fx.ts';

const QUOTE_TTL_MS = 30_000;
const MID: Record<string, bigint> = { 'USD>ILS': 3_710_000n, 'ILS>USD': 269_542n }; // 1/3.71 ≈ 0.269542

export interface FxSimulatorOptions {
  provider?: string;
  mids?: Record<string, bigint>;
  quoteTtlMs?: number;
}

export interface FxOutage {
  quote?: boolean;
  /** true: every convert fails; 'after-fill': the conversion fills and is stored, then the call fails. */
  convert?: boolean | 'after-fill';
}

export class FxSimulator implements FxPort {
  private readonly quotes = new Map<string, FxQuote>();
  private readonly filled = new Map<string, { quoteId: string; conversion: FxConversion }>();
  private readonly inflight = new Map<string, { quoteId: string; promise: Promise<FxConversion> }>();
  private readonly ids = new Sequence('fxq');
  private readonly convIds = new Sequence('fxc');
  private readonly mids: Record<string, bigint>;
  private outage: FxOutage = {};

  readonly clock: Clock;
  readonly provider: string;
  readonly quoteTtlMs: number;
  constructor(clock: Clock = fixedClock(), options: FxSimulatorOptions = {}) {
    this.clock = clock;
    this.provider = options.provider ?? 'simulator';
    this.mids = options.mids ?? MID;
    this.quoteTtlMs = options.quoteTtlMs ?? QUOTE_TTL_MS;
  }

  /** Control hook: per-instance outages. Merges over the current ones; `{ quote: false }` clears one. */
  setOutage(outage: FxOutage): void {
    this.outage = { ...this.outage, ...outage };
  }

  async quote(input: { from: Money; to: Currency; markupBps: bigint; provider?: string }): Promise<FxQuote> {
    if (input.provider !== undefined && input.provider !== this.provider) {
      throw new FxError('PROVIDER_UNAVAILABLE', `Pinned to ${input.provider}, this is ${this.provider}`);
    }
    if (this.outage.quote) throw new FxError('PROVIDER_UNAVAILABLE', 'Simulated FX quote outage');
    if (input.from.currency === input.to) throw new FxError('UNSUPPORTED_PAIR', 'Same currency');
    if (input.from.minor <= 0n) throw new FxError('VALIDATION_FAILED', 'Amount must be positive');
    if (input.markupBps < 0n || input.markupBps > 10_000n) throw new FxError('VALIDATION_FAILED', 'Markup out of range');
    const rateScaled = this.mids[`${input.from.currency}>${input.to}`];
    if (!rateScaled) throw new FxError('UNSUPPORTED_PAIR', `${input.from.currency}>${input.to}`);
    const gross = money(applyRate(input.from.minor, rateScaled), input.to);
    const markup = applyBps(gross, input.markupBps);
    const q: FxQuote = {
      quoteId: this.ids.next(),
      from: input.from,
      to: input.to,
      rateScaled,
      markupBps: input.markupBps,
      total: sub(gross, markup),
      markup,
      expiresAt: addMs(this.clock.now(), this.quoteTtlMs).toISOString(),
      provider: this.provider,
    };
    this.quotes.set(q.quoteId, q);
    return q;
  }

  async convert(quoteId: string, idempotencyKey: string): Promise<FxConversion> {
    const done = this.filled.get(idempotencyKey);
    if (done) {
      if (done.quoteId !== quoteId) throw new FxError('VALIDATION_FAILED', 'Key already used with another quote');
      return done.conversion;
    }
    const pending = this.inflight.get(idempotencyKey);
    if (pending) {
      if (pending.quoteId !== quoteId) throw new FxError('VALIDATION_FAILED', 'Key already used with another quote');
      try {
        return await pending.promise;
      } catch {
        throw new FxError('PROVIDER_UNAVAILABLE', 'Conversion under this key did not complete');
      }
    }
    const promise = this.fill(quoteId, idempotencyKey);
    this.inflight.set(idempotencyKey, { quoteId, promise });
    try {
      return await promise;
    } finally {
      this.inflight.delete(idempotencyKey);
    }
  }

  private async fill(quoteId: string, idempotencyKey: string): Promise<FxConversion> {
    const q = this.quotes.get(quoteId);
    if (!q) throw new FxError('UNKNOWN_QUOTE', quoteId);
    if (this.clock.now().getTime() > Date.parse(q.expiresAt)) throw new FxError('QUOTE_EXPIRED', `Quote older than ${this.quoteTtlMs} ms`);
    if (q.from.minor === 999_999n || this.outage.convert === true) throw new FxError('PROVIDER_UNAVAILABLE', 'Simulated FX outage');
    this.quotes.delete(quoteId);
    await Promise.resolve(); // the fill takes a tick: a same-key call meanwhile awaits it
    const conversion: FxConversion = {
      conversionId: this.convIds.next(),
      quoteId,
      from: q.from,
      total: q.total,
      markup: q.markup,
      rateScaled: q.rateScaled,
      markupBps: q.markupBps,
      status: 'settled',
      provider: q.provider ?? this.provider,
    };
    this.filled.set(idempotencyKey, { quoteId, conversion });
    if (this.outage.convert === 'after-fill') throw new FxError('PROVIDER_UNAVAILABLE', 'Simulated outage after the fill');
    return conversion;
  }
}

export { RATE_SCALE };

// FxPort (REQ-FX-001/002): USD<->ILS quotes locked for 30 s with rate, markup and total; the markup
// comes from plan config and is stored on the journal (fx_markup_bps). Rates are fixed-point bigints
// scaled by 1e6 so no float ever touches money.
import type { Currency, Money } from '@zuz/domain';

export const RATE_SCALE = 1_000_000n;

export interface FxQuote {
  quoteId: string;
  from: Money;
  to: Currency;
  /** Mid-market rate × 1e6 (e.g. 3.71 ILS per USD → 3_710_000n). */
  rateScaled: bigint;
  markupBps: bigint;
  /** What the member receives after markup, in `to`. */
  total: Money;
  /** Markup taken, in `to`. */
  markup: Money;
  expiresAt: string;
  /** The provider that priced this vendor quote (REQ-FX-005); absent on ports that do not say. */
  provider?: string;
}

export interface FxConversion {
  conversionId: string;
  quoteId: string;
  from: Money;
  total: Money;
  markup: Money;
  rateScaled: bigint;
  markupBps: bigint;
  status: 'settled' | 'failed';
  /** The provider that filled it: always the one that issued the quote (REQ-FX-006). */
  provider?: string;
}

export interface FxPort {
  /** The provider this port stands on, when it says (REQ-FX-005). */
  readonly provider?: string;
  /** This provider's own quote lifetime in ms, when it says (REQ-FX-006). */
  readonly quoteTtlMs?: number;
  /** `provider` pins the call to one provider; another provider's name is PROVIDER_UNAVAILABLE. */
  quote(input: { from: Money; to: Currency; markupBps: bigint; provider?: string }): Promise<FxQuote>;
  /**
   * Converts a live quote on the provider that issued it; QUOTE_EXPIRED past that provider's lifetime.
   * Idempotent by key: a replay under a filled key returns the fill even after the expiry, a key
   * presented with another quote is VALIDATION_FAILED.
   */
  convert(quoteId: string, idempotencyKey: string): Promise<FxConversion>;
}

export type FxErrorCode = 'QUOTE_EXPIRED' | 'UNKNOWN_QUOTE' | 'UNSUPPORTED_PAIR' | 'VALIDATION_FAILED' | 'PROVIDER_UNAVAILABLE';

export class FxError extends Error {
  readonly code: FxErrorCode;
  constructor(
    code: FxErrorCode,
    message: string,
  ) {
    super(message);
    this.code = code;
    this.name = 'FxError';
  }
}

/** Fixed-point conversion: amount × rate / 1e6, half-up. */
export function applyRate(minor: bigint, rateScaled: bigint): bigint {
  const scaled = minor * rateScaled;
  const q = scaled / RATE_SCALE;
  const r = scaled % RATE_SCALE;
  return r * 2n >= RATE_SCALE ? q + 1n : q;
}

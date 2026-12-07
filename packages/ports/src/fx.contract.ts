// FxPort contract (TST-FX-001/002 at the port layer).
import { describe, expect, it } from 'vitest';
import { money } from '@zuz/domain';
import { applyRate, FxError, type FxPort } from './fx.ts';

export interface FxContractOptions {
  /** Moves the port's clock past the quote lock (simulator) or waits (sandbox). */
  expireQuotes: (port: FxPort) => Promise<void>;
  /** The port's current instant (a vendor quote has no createdAt); lets the expiry case pin `quoteTtlMs`. */
  now?: (port: FxPort) => Date;
  outageAmountMinor?: bigint;
}

export function fxContract(name: string, make: () => FxPort, opts: FxContractOptions): void {
  describe(`FxPort contract: ${name}`, () => {
    it('quotes with rate, markup and total that reconcile exactly (REQ-FX-001/002)', async () => {
      const q = await make().quote({ from: money(10_000n, 'USD'), to: 'ILS', markupBps: 75n });
      expect(q.to).toBe('ILS');
      expect(q.markupBps).toBe(75n);
      expect(q.rateScaled > 0n).toBe(true);
      const gross = applyRate(q.from.minor, q.rateScaled);
      expect(q.total.minor + q.markup.minor).toBe(gross);
      expect(q.markup.minor >= 0n).toBe(true);
      expect(Date.parse(q.expiresAt)).toBeGreaterThan(0);
    });

    it('converts a live quote once per key and carries the markup bps onto the conversion', async () => {
      const port = make();
      const q = await port.quote({ from: money(5_000n, 'USD'), to: 'ILS', markupBps: 75n });
      const a = await port.convert(q.quoteId, 'conv-1');
      const b = await port.convert(q.quoteId, 'conv-1');
      expect(b).toEqual(a);
      expect(a.markupBps).toBe(75n);
      expect(a.total).toEqual(q.total);
      expect(a.status).toBe('settled');
    });

    it('an expired quote fails with QUOTE_EXPIRED', async () => {
      const port = make();
      const q = await port.quote({ from: money(5_000n, 'USD'), to: 'ILS', markupBps: 75n });
      await opts.expireQuotes(port);
      await expect(port.convert(q.quoteId, 'conv-2')).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
    });

    it('rejects same-currency and non-positive quotes', async () => {
      const port = make();
      await expect(port.quote({ from: money(1n, 'USD'), to: 'USD', markupBps: 0n })).rejects.toBeInstanceOf(FxError);
      await expect(port.quote({ from: money(0n, 'USD'), to: 'ILS', markupBps: 0n })).rejects.toBeInstanceOf(FxError);
    });

    it('names its provider on the vendor quote and the conversion (TST-FX-005)', async () => {
      const port = make();
      const q = await port.quote({ from: money(5_000n, 'USD'), to: 'ILS', markupBps: 0n });
      expect(typeof q.provider).toBe('string');
      if (port.provider !== undefined) expect(q.provider).toBe(port.provider);
      const c = await port.convert(q.quoteId, 'conv-p1');
      expect(c.provider).toBe(q.provider);
    });

    it('a quote pinned to another provider is PROVIDER_UNAVAILABLE, never served by someone else (TST-FX-005)', async () => {
      const port = make();
      await expect(
        port.quote({ from: money(5_000n, 'USD'), to: 'ILS', markupBps: 0n, provider: 'no-such-provider' }),
      ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      const q = await port.quote({ from: money(5_000n, 'USD'), to: 'ILS', markupBps: 0n, ...(port.provider ? { provider: port.provider } : {}) });
      expect(q.provider).toBeDefined();
    });

    it('expiry is per quote: a quote taken after the lifetime passed is live again (TST-FX-006)', async () => {
      const port = make();
      const startedAt = opts.now?.(port);
      const old = await port.quote({ from: money(5_000n, 'USD'), to: 'ILS', markupBps: 0n });
      if (port.quoteTtlMs !== undefined && startedAt !== undefined) {
        expect(Date.parse(old.expiresAt) - startedAt.getTime()).toBe(port.quoteTtlMs);
      }
      await opts.expireQuotes(port);
      const fresh = await port.quote({ from: money(5_000n, 'USD'), to: 'ILS', markupBps: 0n });
      await expect(port.convert(old.quoteId, 'conv-e1')).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
      await expect(port.convert(fresh.quoteId, 'conv-e2')).resolves.toMatchObject({ status: 'settled' });
    });

    it('a convert replayed under a filled key returns the fill even after the expiry (TST-FX-006)', async () => {
      const port = make();
      const q = await port.quote({ from: money(5_000n, 'USD'), to: 'ILS', markupBps: 75n });
      const a = await port.convert(q.quoteId, 'conv-r1');
      await opts.expireQuotes(port);
      await expect(port.convert(q.quoteId, 'conv-r1')).resolves.toEqual(a);
    });

    it('two concurrent converts under one key never answer UNKNOWN_QUOTE or QUOTE_EXPIRED and fill once (TST-FX-006)', async () => {
      const port = make();
      const q = await port.quote({ from: money(5_000n, 'USD'), to: 'ILS', markupBps: 75n });
      const [x, y] = await Promise.allSettled([port.convert(q.quoteId, 'conv-f1'), port.convert(q.quoteId, 'conv-f1')]);
      for (const r of [x, y]) {
        if (r.status === 'rejected') {
          expect((r.reason as FxError).code).not.toBe('UNKNOWN_QUOTE');
          expect((r.reason as FxError).code).not.toBe('QUOTE_EXPIRED');
        }
      }
      const filled = [x, y].filter((r) => r.status === 'fulfilled').map((r) => (r as PromiseFulfilledResult<{ conversionId: string }>).value.conversionId);
      expect(filled.length).toBeGreaterThan(0);
      expect(new Set(filled).size).toBe(1);
    });

    it('a key used with one quote and presented with another is VALIDATION_FAILED, not the first fill (TST-FX-006)', async () => {
      const port = make();
      const a = await port.quote({ from: money(5_000n, 'USD'), to: 'ILS', markupBps: 0n });
      const b = await port.quote({ from: money(6_000n, 'USD'), to: 'ILS', markupBps: 0n });
      await port.convert(a.quoteId, 'conv-k1');
      await expect(port.convert(b.quoteId, 'conv-k1')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    });

    if (opts.outageAmountMinor !== undefined) {
      it('a provider rejection voids the quote with PROVIDER_UNAVAILABLE and no conversion', async () => {
        const port = make();
        const q = await port.quote({ from: money(opts.outageAmountMinor!, 'USD'), to: 'ILS', markupBps: 75n });
        await expect(port.convert(q.quoteId, 'conv-o')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      });
    }
  });
}

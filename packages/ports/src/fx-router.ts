// FxRouter (REQ-FX-005/006/007): one FxPort over several providers. A composite adapter behind the existing
// port, not a second port. Modes: `primary_fallback` (the list order is the preference; a PROVIDER_UNAVAILABLE
// at vendor-QUOTE time tries the next provider) and `exclusive` (exactly one provider, no standby).
// The router's quote id is `<provider>:<vendor quote id>` (split at the first `:`), so `convert` goes to the
// issuer with no router state. A convert is never retried elsewhere and the key passes through unchanged.
import type { Currency, Money } from '@zuz/domain';
import { FxError, type FxConversion, type FxPort, type FxQuote } from './fx.ts';

export interface FxRouterPolicy {
  mode: 'primary_fallback' | 'exclusive';
}

type QuoteInput = { from: Money; to: Currency; markupBps: bigint; provider?: string };

const ALL_DOWN = 'No FX provider is available';

export class FxRouter implements FxPort {
  private readonly byName = new Map<string, FxPort>();
  private readonly order: string[] = [];

  constructor(providers: readonly FxPort[], policy: FxRouterPolicy) {
    if (providers.length === 0) throw new Error('FxRouter needs at least one provider');
    if (policy.mode === 'exclusive' && providers.length !== 1) throw new Error('FxRouter exclusive mode takes exactly one provider');
    for (const p of providers) {
      const name = p.provider;
      if (typeof name !== 'string' || name === '') throw new Error('FxRouter providers must be named');
      if (name.includes(':')) throw new Error(`FxRouter provider name must not contain ":": ${name}`);
      if (this.byName.has(name)) throw new Error(`FxRouter duplicate provider: ${name}`);
      this.byName.set(name, p);
      this.order.push(name);
    }
  }

  async quote(input: QuoteInput): Promise<FxQuote> {
    if (input.provider !== undefined) {
      // Pinned: that provider only, never a fallback.
      const member = this.byName.get(input.provider);
      if (!member) throw new FxError('PROVIDER_UNAVAILABLE', ALL_DOWN);
      return this.issue(input.provider, member, input);
    }
    for (const name of this.order) {
      try {
        return await this.issue(name, this.byName.get(name)!, input);
      } catch (e) {
        if (!(e instanceof FxError) || e.code !== 'PROVIDER_UNAVAILABLE') throw e;
      }
    }
    throw new FxError('PROVIDER_UNAVAILABLE', ALL_DOWN);
  }

  async convert(quoteId: string, idempotencyKey: string): Promise<FxConversion> {
    const at = quoteId.indexOf(':');
    if (at <= 0) throw new FxError('UNKNOWN_QUOTE', 'Unknown quote');
    const name = quoteId.slice(0, at);
    const member = this.byName.get(name);
    // The issuer cannot be asked, so whether it filled is unknown: not UNKNOWN_QUOTE.
    if (!member) throw new FxError('PROVIDER_UNAVAILABLE', ALL_DOWN);
    // Always the issuer, never judged here: it refuses an expired quote or replays a fill under the key.
    const c = await member.convert(quoteId.slice(at + 1), idempotencyKey);
    return { ...c, quoteId, provider: name };
  }

  private async issue(name: string, member: FxPort, input: QuoteInput): Promise<FxQuote> {
    const q = await member.quote(input);
    return { ...q, quoteId: `${name}:${q.quoteId}`, provider: name };
  }
}

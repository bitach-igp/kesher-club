// Void stale conversions (T-0520, SEQ-08, ADR-014 decision 7; amended by T-1233): a conversion whose vendor was never asked to
// fill it (no ops.fx_hedge_attempt row, so no convert was ever sent) and that is still submitted once no quote can be alive for it is
// failed with QUOTE_EXPIRED, its reserve returned, and nothing posts. A conversion the vendor WAS asked about is left alone: only a
// definite vendor answer on its highest attempt closes it, by a retry of its key (T-1235 adds a sweep that replays it). Runs every
// minute; idempotent across runs; it makes no vendor call.
import type { FxService } from '@zuz/api/fx/service';

export const VOID_STALE_CYCLE_MS = 60_000;

export interface VoidStaleReport {
  ranAt: string;
  voided: string[];
}

export class VoidStaleConversionsJob {
  private readonly fx: Pick<FxService, 'voidStale'>;
  private readonly clock: () => Date;
  constructor(
    fx: Pick<FxService, 'voidStale'>,
    clock: () => Date = () => new Date(),
  ) {
    this.fx = fx;
    this.clock = clock;
  }

  async run(): Promise<VoidStaleReport> {
    const now = this.clock();
    const voided = await this.fx.voidStale(now);
    // `voidStale` settles a conversion whose settle journal had already posted; only the ones it failed are voided.
    return { ranAt: now.toISOString(), voided: voided.filter((t) => t.state === 'failed').map((t) => t.id) };
  }
}

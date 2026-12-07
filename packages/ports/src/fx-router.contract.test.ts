// FxRouter behind the FxPort contract (TST-FX-005/006/007): two simulators in primary_fallback, one in exclusive.
import { fixedClock, type AdvanceableClock } from './base.ts';
import { fxContract } from './fx.contract.ts';
import { FxSimulator } from './fx.simulator.ts';
import type { FxPort } from './fx.ts';
import { FxRouter } from './fx-router.ts';

const clocks = new WeakMap<FxPort, AdvanceableClock>();

function make(mode: 'primary_fallback' | 'exclusive', names: string[]): () => FxPort {
  return () => {
    const clock = fixedClock() as AdvanceableClock;
    const router = new FxRouter(
      names.map((provider) => new FxSimulator(clock, { provider })),
      { mode },
    );
    clocks.set(router, clock);
    return router;
  };
}

const opts = {
  expireQuotes: async (port: FxPort) => clocks.get(port)!.advance(30_001),
  now: (port: FxPort) => clocks.get(port)!.now(),
  outageAmountMinor: 999_999n,
};

fxContract('router (primary_fallback, two simulators)', make('primary_fallback', ['alpha', 'beta']), opts);
fxContract('router (exclusive, one simulator)', make('exclusive', ['alpha']), opts);

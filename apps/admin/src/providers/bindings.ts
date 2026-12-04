// Providers table rows (A07): every port in every market with its current binding, switch-on readiness
// and kill switch state, built from the port catalogue plus the stored bindings and flags. Bindings are
// per market (T-0913); flags are club-wide, so both markets' rows show the same flags. A row is live only
// where a vendor is bound: a flag on over the simulator is that market still on the simulator (T-0916).
import { PORTS, type Market, type PortDescriptor } from '@zuz/ports';
import type { FlagState, ProviderBinding } from '../data/types.ts';
import { evaluateFlip, gatesFor } from './release-gates.ts';

export interface ProviderRow {
  capability: string;
  market: Market;
  port: string;
  direction: PortDescriptor['direction'];
  binding: string;
  vendors: readonly string[];
  degraded: boolean;
  contractGreenNights: number;
  flags: { key: string; on: boolean; gatesTicked: number; gatesTotal: number; pending: boolean }[];
  /** "live" when a flag is on and a vendor is bound in this market; "ready" when at least one flag could go live now; "simulator" when nothing is bound yet. */
  status: 'live' | 'degraded' | 'ready' | 'simulator' | 'blocked';
}

const MARKETS: readonly Market[] = ['IL', 'US'];

export function providerRows(bindings: readonly ProviderBinding[], flags: readonly FlagState[]): ProviderRow[] {
  const byKey = new Map(flags.map((f) => [f.key, f]));
  // Only markets the console has a binding for (T-1180): a market with no API configured has no rows, not simulator rows.
  const markets = MARKETS.filter((m) => bindings.some((x) => x.market === m));
  return PORTS.flatMap((p) => markets.map((market) => {
    const b = bindings.find((x) => x.capability === p.capability && x.market === market);
    const rows = p.flags.map((key) => {
      const f = byKey.get(key);
      const total = gatesFor(key).length;
      return { key, on: f?.on ?? false, gatesTicked: f ? f.gatesTicked.filter((g) => gatesFor(key).some((x) => x.id === g)).length : 0, gatesTotal: total, pending: f?.pendingFlip !== undefined };
    });
    const anyOn = rows.some((r) => r.on);
    const anyReady = rows.some((r) => !r.on && evaluateFlip(r.key, byKey.get(r.key)?.gatesTicked ?? [], []).gatesComplete);
    const bound = b !== undefined && b.binding !== 'simulator';
    const status: ProviderRow['status'] = b?.degraded ? 'degraded' : anyOn && bound ? 'live' : anyOn ? 'simulator' : !bound ? (anyReady ? 'ready' : 'simulator') : anyReady ? 'ready' : 'blocked';
    return { capability: p.capability, market, port: p.port, direction: p.direction, binding: b?.binding ?? 'simulator', vendors: p.vendors, degraded: b?.degraded ?? false, contractGreenNights: b?.contractGreenNights ?? 0, flags: rows, status };
  }));
}

// T-1422: a per-run id prefix for the simulators of a `*.pg.test.ts`. A simulator numbers its ids from 1 in every process (`Sequence`), while the Postgres a probe
// runs on keeps what they were stored in (`ops.external_ref`, `identity.kyc_session`, `cards.card`), so a second run would meet the first run's vendor ids.
import { randomBytes } from 'node:crypto';
import { Sequence } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';

/** `Sequence.prefix` is TypeScript-private; this is the one place it is read. */
const prefixOf = (s: Sequence): string => (s as unknown as { prefix: string }).prefix;

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && Object.getPrototypeOf(v) === Object.prototype;

/**
 * Re-prefixes every `Sequence` of the given simulators with `_<tag>` (`load_000001` becomes `load_<tag>_000001`) and returns the tag. A `SimulatorHost` stands for every
 * simulator in `host.simulators`; any other target is one simulator (for example a subclass the test builds itself). Call it once in `beforeAll`, right after the host
 * (and any own simulator) is built and before any id is minted. It is for `*.pg.test.ts` files, whose database outlives the run; PGlite tests do not need it.
 */
export function freshSimulatorIds(targets: readonly object[], tag: string = randomBytes(4).toString('hex')): string {
  if (!/^[0-9a-f]{8}$/.test(tag)) throw new Error(`freshSimulatorIds: the tag must be 8 lowercase hex characters, got ${JSON.stringify(tag)}`);
  const sims = targets.flatMap((t) => (t instanceof SimulatorHost ? Object.values(t.simulators) : [t]));
  const fresh = (s: Sequence): Sequence => new Sequence(`${prefixOf(s)}_${tag}`);
  for (const sim of sims) {
    for (const [key, value] of Object.entries(sim)) {
      if (value instanceof Sequence) Reflect.set(sim, key, fresh(value));
      else if (isPlain(value)) {
        for (const [k, v] of Object.entries(value)) if (v instanceof Sequence) Reflect.set(value, k, fresh(v));
      }
    }
  }
  return tag;
}

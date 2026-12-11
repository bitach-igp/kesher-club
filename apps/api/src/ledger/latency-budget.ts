// T-1449: the budget and percentile for the serial post-latency check in balance-lock.pg.test.ts.
// The default is strict (100 ms) and is what the desktop real-Postgres run uses. A hosted CI runner shares two vCPUs between the
// test process and the Postgres container, so ci.yml sets PG_POST_P99_BUDGET_MS higher, with the reasoning beside it. The budget can
// never exceed the 300 ms JIT p99 target: this check times the ledger post alone, which is only a part of the JIT answer.

export const DEFAULT_POST_P99_BUDGET_MS = 100;
export const JIT_P99_CEILING_MS = 300;

/** The post p99 budget in ms: strict default when unset or empty; a whole number from 1 to 300 otherwise; anything else throws. */
export function postP99BudgetMs(env: Record<string, string | undefined>): number {
  const raw = env['PG_POST_P99_BUDGET_MS'];
  if (raw === undefined || raw === '') return DEFAULT_POST_P99_BUDGET_MS;
  const n = /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < 1 || n > JIT_P99_CEILING_MS) {
    throw new Error(`PG_POST_P99_BUDGET_MS must be a whole number of milliseconds from 1 to ${JIT_P99_CEILING_MS} (the JIT p99 target), got ${JSON.stringify(raw)}`);
  }
  return n;
}

/** Nearest-rank 99th percentile (the ceil(0.99 n)-th smallest sample); the input is not changed. */
export function p99Of(samples: readonly number[]): number {
  if (samples.length === 0) throw new Error('p99Of needs at least one sample');
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.99) - 1]!;
}

// T-1449: the budget and percentile helpers behind the serial post-latency check in balance-lock.pg.test.ts. Plain unit tests (no Postgres).
import { describe, expect, it } from 'vitest';
import { DEFAULT_POST_P99_BUDGET_MS, JIT_P99_CEILING_MS, p99Of, postP99BudgetMs } from './latency-budget.ts';

describe('postP99BudgetMs', () => {
  it('is the strict 100 ms default when the variable is unset or empty (the desktop real-Postgres run)', () => {
    expect(DEFAULT_POST_P99_BUDGET_MS).toBe(100);
    expect(postP99BudgetMs({})).toBe(100);
    expect(postP99BudgetMs({ PG_POST_P99_BUDGET_MS: '' })).toBe(100);
  });
  it('reads a whole number of milliseconds from PG_POST_P99_BUDGET_MS', () => {
    expect(postP99BudgetMs({ PG_POST_P99_BUDGET_MS: '200' })).toBe(200);
    expect(postP99BudgetMs({ PG_POST_P99_BUDGET_MS: '300' })).toBe(JIT_P99_CEILING_MS);
  });
  it.each(['abc', '0', '-5', '12.5', '1e2', '301', '1000', ' 200'])('refuses %j instead of guessing: a bad budget must not pass quietly', (v) => {
    expect(() => postP99BudgetMs({ PG_POST_P99_BUDGET_MS: v })).toThrow(/PG_POST_P99_BUDGET_MS/);
  });
});

describe('p99Of', () => {
  it('is the nearest-rank 99th percentile: the 198th of 200 sorted samples', () => {
    const xs = Array.from({ length: 200 }, (_, i) => i + 1);
    expect(p99Of(xs)).toBe(198);
  });
  it('does not mutate its input and is order independent', () => {
    const xs = [5, 1, 3];
    expect(p99Of(xs)).toBe(5);
    expect(xs).toEqual([5, 1, 3]);
  });
  it('two slow samples in 200 do not decide the p99, three do', () => {
    const base = Array.from({ length: 200 }, () => 5);
    expect(p99Of([...base.slice(2), 900, 900])).toBe(5);
    expect(p99Of([...base.slice(3), 900, 900, 900])).toBe(900);
  });
  it('refuses no samples', () => {
    expect(() => p99Of([])).toThrow();
  });
});

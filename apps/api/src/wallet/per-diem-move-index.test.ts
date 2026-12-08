// TST-PAY-012 (T-1322, REQ-PAY-012): the partial index that serves the per-diem move resume scans exists, is valid, and the real SQL of
// both scans (T-1321's MOVE_RESUME_SQL and MOVE_PAST_HORIZON_SQL, imported) can use it. The realistic plan on Postgres 16 with data
// comes from handoff/desktop/T-1322-per-diem-move-index.md.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { MOVE_PAST_HORIZON_SQL, MOVE_RESUME_SQL } from './per-diem-move-select.ts';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(async () => {
  await db.close();
});

const NOW = new Date('2026-12-08T12:00:00Z');
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

async function planOf(sql: string, params: unknown[]): Promise<string> {
  await db.query('set enable_seqscan = off');
  try {
    const r = await db.query<Record<string, string>>(`explain ${sql}`, params);
    return r.rows.map((row) => Object.values(row).join(' ')).join('\n');
  } finally {
    await db.query('reset enable_seqscan');
  }
}

describe('transfer_per_diem_move_idx (TST-PAY-012)', () => {
  it('is a valid partial btree on (created_at, id) for per-diem first legs in submitted and settled', async () => {
    const r = await db.query<{ indexdef: string; indisvalid: boolean }>(
      `select i.indexdef, x.indisvalid
         from pg_indexes i
         join pg_index x on x.indexrelid = (i.schemaname || '.' || i.indexname)::regclass
        where i.schemaname = 'ops' and i.tablename = 'transfer' and i.indexname = 'transfer_per_diem_move_idx'`,
    );
    expect(r.rows).toHaveLength(1);
    const def = r.rows[0]?.indexdef ?? '';
    expect(def).toContain('USING btree (created_at, id)');
    expect(def).toContain("kind = 'p2p'::text");
    expect(def).toContain('to_party_id IS NULL');
    expect(def).toContain('from_party_id IS NOT NULL');
    expect(def).toContain("note ~~ 'pdm1:%'::text");
    expect(def).toContain("state = ANY (ARRAY['submitted'::text, 'settled'::text])");
    expect(r.rows[0]?.indisvalid).toBe(true);
  });

  it("is named by the plan of MOVE_RESUME_SQL when sequential scans are off", async () => {
    const plan = await planOf(MOVE_RESUME_SQL, [
      'IL',
      new Date(NOW.getTime() - 5 * 60_000),
      new Date(NOW.getTime() - 30 * 86_400_000),
      '-infinity',
      NIL_UUID,
      20,
    ]);
    expect(plan).toContain('transfer_per_diem_move_idx');
  });

  it("is named by the plan of MOVE_PAST_HORIZON_SQL when sequential scans are off", async () => {
    const horizon = new Date(NOW.getTime() - 30 * 86_400_000);
    const plan = await planOf(MOVE_PAST_HORIZON_SQL, ['IL', horizon, new Date(horizon.getTime() - 7 * 86_400_000), 20]);
    expect(plan).toContain('transfer_per_diem_move_idx');
  });
});

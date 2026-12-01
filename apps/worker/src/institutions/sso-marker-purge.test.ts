// T-1125 the SSO marker purge sweep (REQ-AUTH-008): expired SSO markers go, live ones and every other kind stay, bounded per run, idempotent.
import { uuidv7 } from '@kesher/domain';
import { createTestDatabase, type TestDatabase } from '@kesher/api/test-db';
import { SSO_MARKER_KINDS } from '@kesher/api/ops/workflow-marker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SSO_PURGE_CYCLE_MS, SsoMarkerPurgeJob } from './sso-marker-purge.ts';

const NOW = new Date('2026-11-26T12:00:00Z');
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);
let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(async () => db.close());

const put = (kind: string, createdAt: Date, id = uuidv7(createdAt)) => db.query(`insert into ops.workflow_marker (kind, subject_id, value, created_at) values ($1, $2, 'v', $3)`, [kind, id, createdAt]);
const kinds = async () => (await db.query<{ kind: string; n: number }>('select kind, count(*)::int as n from ops.workflow_marker group by kind order by kind')).rows;

describe('SsoMarkerPurgeJob (T-1125)', () => {
  it('runs every 15 minutes, deletes SSO markers older than 70 minutes of every SSO kind, keeps younger ones and every other kind, and a repeat finds nothing', async () => {
    expect(SSO_PURGE_CYCLE_MS).toBe(900_000);
    for (const k of SSO_MARKER_KINDS) {
      await put(k, ago(71));
      await put(k, ago(69));
    }
    for (const k of ['credit_outcome', 'payout_payee', 'membership_lost_key', 'subaccount_purpose:crowded']) await put(k, ago(24 * 60));
    await put('subaccount_owner:crowded', ago(24 * 60));
    const job = new SsoMarkerPurgeJob(db, () => NOW);
    expect(await job.run()).toEqual({ ranAt: NOW.toISOString(), purged: SSO_MARKER_KINDS.length });
    const left = await kinds();
    for (const k of SSO_MARKER_KINDS) expect(left.find((r) => r.kind === k)?.n, k).toBe(1);
    for (const k of ['credit_outcome', 'payout_payee', 'membership_lost_key', 'subaccount_purpose:crowded', 'subaccount_owner:crowded']) expect(left.find((r) => r.kind === k)?.n, k).toBe(1);
    expect(await job.run()).toEqual({ ranAt: NOW.toISOString(), purged: 0 });
  });

  it('works a backlog off in bounded batches over several runs', async () => {
    for (let i = 0; i < 7; i += 1) await put('sso_link_start', ago(120 + i));
    const job = new SsoMarkerPurgeJob(db, () => NOW, 3, 2);
    expect((await job.run()).purged).toBe(6);
    expect((await job.run()).purged).toBe(1);
    expect((await job.run()).purged).toBe(0);
  });
});

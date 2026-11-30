// ExpireInvitesJob (T-1135): invites and request links past their 14 days are ended by the worker, so an abandoned invite no longer keeps a
// stranger's sealed phone. Real services on a real schema, a fake clock. Only live rows are ever written: a claimed invite or link is never
// touched, a repeat finds nothing, and one run is bounded. Phone columns hold made-up bytes; the sweep never opens them.
import { createApp, type App } from '@kesher/api/app';
import { generateSigningKey } from '@kesher/api/auth/tokens';
import { createRegistry } from '@kesher/api/registry';
import { createTestDatabase, type TestDatabase } from '@kesher/api/test-db';
import { INVITE_TTL_MS } from '@kesher/api/p2p/recipient-invite';
import { LINK_TTL_MS } from '@kesher/api/p2p/request-link';
import { createMetrics, uuidv7 } from '@kesher/domain';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { noLock, Scheduler, type Job } from '../scheduler.ts';
import { EXPIRE_INVITES_CYCLE_MS, ExpireInvitesJob, MAX_BATCHES } from './expire-invites.ts';

let db: TestDatabase;
let app: App;
const T0 = new Date('2026-11-10T09:00:00Z');
let now = T0;
let n = 0;
const at = (ms: number) => new Date(T0.getTime() + ms);

/** An invite row as the API leaves it: a sealed phone while live, none once claimed or expired. */
async function invite(status: 'open' | 'claimable' | 'claimed', createdAt: Date): Promise<string> {
  const id = uuidv7(createdAt);
  n += 1;
  const idx = Buffer.alloc(32, n % 255);
  const recipient = status === 'open' ? null : uuidv7(createdAt);
  await db.query(
    `insert into ops.recipient_invite (id, sender_party_id, phone_index, phone_sealed, status, recipient_party_id, created_at, expires_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $7)`,
    [id, uuidv7(createdAt), idx, status === 'claimed' ? null : Buffer.from([1, 2, 3, n % 255]), status, recipient, createdAt, new Date(createdAt.getTime() + INVITE_TTL_MS)],
  );
  await db.query(`insert into ops.recipient_invite_event (invite_id, from_status, to_status, at) values ($1, null, 'open', $2)`, [id, createdAt]);
  return id;
}

async function link(status: 'open' | 'claimed' | 'cancelled', createdAt: Date): Promise<string> {
  const id = uuidv7(createdAt);
  n += 1;
  let requestId: string | null = null;
  let claimer: string | null = null;
  if (status === 'claimed') {
    requestId = uuidv7(createdAt);
    claimer = uuidv7(createdAt);
    await db.query(
      `insert into ops.payment_request (id, idempotency_key, requester_party_id, payer_party_id, amount_minor, currency, status, created_at, expires_at, updated_at) values ($1, $2, $3, $4, 100, 'ILS', 'open', $5, $6, $5)`,
      [requestId, `test-link-${requestId}`, uuidv7(createdAt), claimer, createdAt, new Date(createdAt.getTime() + LINK_TTL_MS)],
    );
  }
  await db.query(
    `insert into ops.request_link (id, requester_party_id, token_hash, amount_minor, currency, status, payment_request_id, claimed_by_party_id, created_at, expires_at, updated_at)
     values ($1, $2, $3, 5000, 'ILS', $4, $5, $6, $7, $8, $7)`,
    [id, uuidv7(createdAt), Buffer.alloc(32, (n * 7) % 255), status, requestId, claimer, createdAt, new Date(createdAt.getTime() + LINK_TTL_MS)],
  );
  return id;
}

const inv = async (id: string) => (await db.query<{ status: string; sealed: boolean; updated_at: Date }>('select status, phone_sealed is not null as sealed, updated_at from ops.recipient_invite where id = $1', [id])).rows[0]!;
const lnk = async (id: string) => (await db.query<{ status: string; updated_at: Date }>('select status, updated_at from ops.request_link where id = $1', [id])).rows[0]!;
const events = async (id: string) => (await db.query<{ to_status: string }>('select to_status from ops.recipient_invite_event where invite_id = $1 order by id', [id])).rows.map((r) => r.to_status);
const real = () => new ExpireInvitesJob(app.services.recipientInvites, app.services.requestLinks, () => now);

beforeAll(async () => {
  db = await createTestDatabase();
  const { registry } = createRegistry('sim');
  app = createApp({ db, registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.kesher.example', clock: () => now });
}, 60_000);
afterAll(async () => db.close());
beforeEach(async () => {
  now = T0;
  // each test starts from an empty set of live rows
  await db.query(`update ops.recipient_invite set status = 'expired', phone_sealed = null where status in ('open','claimable')`);
  await db.query(`update ops.request_link set status = 'expired' where status = 'open'`);
});
afterEach(() => vi.restoreAllMocks());

describe('the invite and link expiry sweep (T-1135)', () => {
  it('ends what is 14 days old: sealed phones are cleared, claimed and cancelled rows are untouched, each ended invite has one history row, and a repeat finds nothing', async () => {
    const open = await invite('open', T0);
    const claimable = await invite('claimable', T0);
    const claimed = await invite('claimed', T0);
    const young = await invite('open', at(60_000));
    const lOpen = await link('open', T0);
    const lClaimed = await link('claimed', T0);
    const lCancelled = await link('cancelled', T0);
    const lYoung = await link('open', at(60_000));
    const claimedBefore = await inv(claimed);
    const linkClaimedBefore = await lnk(lClaimed);
    const linkCancelledBefore = await lnk(lCancelled);

    const job = real();
    now = at(INVITE_TTL_MS - 1);
    expect(await job.run()).toEqual({ ranAt: now.toISOString(), invitesExpired: 0, linksExpired: 0 });

    now = at(INVITE_TTL_MS);
    expect(await job.run()).toEqual({ ranAt: now.toISOString(), invitesExpired: 2, linksExpired: 1 });
    for (const id of [open, claimable]) expect(await inv(id)).toMatchObject({ status: 'expired', sealed: false });
    expect(await events(open)).toEqual(['open', 'expired']);
    expect(await events(claimable)).toEqual(['open', 'expired']);
    expect(await inv(young)).toMatchObject({ status: 'open', sealed: true }); // a minute younger: not yet
    expect(await inv(claimed)).toEqual(claimedBefore);
    expect(await events(claimed)).toEqual(['open']);
    expect(await lnk(lOpen)).toMatchObject({ status: 'expired' });
    expect(await lnk(lClaimed)).toEqual(linkClaimedBefore);
    expect(await lnk(lCancelled)).toEqual(linkCancelledBefore);
    expect(await lnk(lYoung)).toMatchObject({ status: 'open' });

    expect(await job.run()).toMatchObject({ invitesExpired: 0, linksExpired: 0 }); // idempotent

    now = at(INVITE_TTL_MS + 60_000);
    expect(await job.run()).toMatchObject({ invitesExpired: 1, linksExpired: 1 });
    expect(await inv(young)).toMatchObject({ status: 'expired', sealed: false });
    expect(await lnk(lYoung)).toMatchObject({ status: 'expired' });
    expect(await job.run()).toMatchObject({ invitesExpired: 0, linksExpired: 0 });
    expect(await events(young)).toEqual(['open', 'expired']);
  });

  it('is bounded: a run takes at most batch x maxBatches of each kind and the rest waits for the next run', async () => {
    expect(MAX_BATCHES).toBeGreaterThanOrEqual(1);
    for (let i = 0; i < 7; i += 1) {
      await invite('open', at(i));
      await link('open', at(i));
    }
    const job = new ExpireInvitesJob(app.services.recipientInvites, app.services.requestLinks, () => now, 2, 2); // 4 of each per run
    now = at(INVITE_TTL_MS + 100);
    expect(await job.run()).toMatchObject({ invitesExpired: 4, linksExpired: 4 });
    expect(await db.query(`select 1 from ops.recipient_invite where status = 'open'`).then((r) => r.rows.length)).toBe(3);
    expect(await job.run()).toMatchObject({ invitesExpired: 3, linksExpired: 3 });
    expect(await job.run()).toMatchObject({ invitesExpired: 0, linksExpired: 0 });
  });

  it('a batch that comes back full is followed by another in the same run, until one comes back short', async () => {
    for (let i = 0; i < 5; i += 1) await invite('open', at(i));
    const calls: number[] = [];
    const counting = { expireDue: async (nowArg: Date, o: { limit?: number } = {}) => { const r = await app.services.recipientInvites.expireDue(nowArg, o); calls.push(r); return r; } };
    now = at(INVITE_TTL_MS + 100);
    const job = new ExpireInvitesJob(counting, app.services.requestLinks, () => now, 2, 10);
    expect(await job.run()).toMatchObject({ invitesExpired: 5 });
    expect(calls).toEqual([2, 2, 1]);
  });

  it('a link or invite that left open (claimed, cancelled, made claimable) after its time passed is skipped: nothing is written and request_link_guard never trips', async () => {
    // The true read-then-claim race (a claim committing between the sweep's select and its update) needs two sessions; it is the desktop
    // handoff's step on real Postgres. Here: the state the race ends in, a row past its time that is no longer open.
    const id = await invite('open', T0);
    const l = await link('open', T0);
    await db.query(`update ops.recipient_invite set status = 'claimable', recipient_party_id = $2 where id = $1`, [id, uuidv7(T0)]);
    await db.query(`update ops.request_link set status = 'cancelled' where id = $1`, [l]);
    now = at(INVITE_TTL_MS + 1);
    expect(await app.services.requestLinks.expireDue(now)).toBe(0);
    expect(await lnk(l)).toMatchObject({ status: 'cancelled' });
    expect(await real().run()).toMatchObject({ invitesExpired: 1, linksExpired: 0 }); // the claimable invite is still live, so it does end
    expect(await inv(id)).toMatchObject({ status: 'expired', sealed: false });
  });

  it('one kind failing does not stop the other, and the run is reported failed', async () => {
    const l = await link('open', T0);
    const failing = { expireDue: async () => { throw new Error('boom'); } };
    const job = new ExpireInvitesJob(failing, app.services.requestLinks, () => now);
    now = at(LINK_TTL_MS + 1);
    await expect(job.run()).rejects.toThrow('boom');
    expect(await lnk(l)).toMatchObject({ status: 'expired' });
    const failingLinks = { expireDue: async () => { throw new Error('links down'); } };
    const i = await invite('open', at(10));
    now = at(INVITE_TTL_MS + 100);
    await expect(new ExpireInvitesJob(app.services.recipientInvites, failingLinks, () => now).run()).rejects.toThrow('links down');
    expect(await inv(i)).toMatchObject({ status: 'expired', sealed: false });
  });
});

describe('the sweep on the scheduler (T-0053 metrics)', () => {
  const lines: Record<string, unknown>[] = [];
  beforeEach(() => {
    lines.length = 0;
    vi.useFakeTimers({ now: 0 });
  });
  afterEach(() => vi.useRealTimers());

  it('runs every 15 minutes as a club job, emits job.age_s after a run and job.failure when it throws', async () => {
    let fail = false;
    const stub = { expireDue: async () => { if (fail) throw new Error('x'); return 0; } };
    const body = new ExpireInvitesJob(stub, stub, () => new Date(0));
    const job: Job = { name: 'p2p-expire-invites', scope: 'club', everyMs: EXPIRE_INVITES_CYCLE_MS, run: () => body.run() };
    expect(EXPIRE_INVITES_CYCLE_MS).toBe(15 * 60_000);
    const s = new Scheduler([job], noLock, () => undefined, createMetrics({ write: (l) => lines.push(JSON.parse(l) as Record<string, unknown>) }));
    s.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(lines.filter((l) => 'job.age_s' in l)).toEqual([expect.objectContaining({ job: 'p2p-expire-invites', 'job.age_s': 0 })]);
    fail = true;
    await vi.advanceTimersByTimeAsync(EXPIRE_INVITES_CYCLE_MS);
    expect(lines.filter((l) => 'job.failure' in l)).toEqual([expect.objectContaining({ job: 'p2p-expire-invites', 'job.failure': 1 })]);
    const stopping = s.stop();
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
  });
});

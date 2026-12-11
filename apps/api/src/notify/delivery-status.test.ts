// T-1414 (enabling; T-1154 D1 to D3): the delivery status store on PGlite with the real migrations. S4 is NOT a race here (PGlite is one connection, so the two
// calls run one after the other): it pins the second writer's `on conflict do nothing` then re-read path. The race is P1 in `delivery-status.pg.test.ts`.
import { readFileSync, readdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { DeliveryStatusStore } from './delivery-status.ts';

const NOW = new Date('2026-12-10T09:00:00Z');
const LATER = new Date('2026-12-10T09:05:00Z');

describe('T-1414 DeliveryStatusStore', () => {
  let db: TestDatabase;
  let store: DeliveryStatusStore;
  beforeAll(async () => {
    db = await createTestDatabase();
    store = new DeliveryStatusStore(db, 'IL');
  }, 60_000);
  afterAll(() => db.close());

  const refs = async (provider: string, id: string) => (await db.query<{ entity_id: string }>(`select entity_id from ops.external_ref where entity_type = 'notify_message' and provider = $1 and external_id = $2`, [provider, id])).rows;
  const rows = async (provider: string) => (await db.query<{ status: string; failure_code: string | null; updated_at: Date; market: string }>(`select status, failure_code, updated_at, market from ops.notify_delivery where provider = $1`, [provider])).rows;
  const rec = (provider: string, id: string, status: 'queued' | 'sent' | 'failed', failureCode?: 'INVALID_RECIPIENT' | 'UNSUBSCRIBED', now = NOW) =>
    store.record({ provider, vendorMessageId: id, channel: 'email', status, ...(failureCode ? { failureCode } : {}), occurredAt: now, now });

  it('S1 the first record for an unseen vendor id writes one external_ref row and one status row; latest answers it with the vendor id', async () => {
    await rec('ses-s1', 'm-s1', 'queued');
    expect(await refs('ses-s1', 'm-s1')).toHaveLength(1);
    const r = await rows('ses-s1');
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ status: 'queued', failure_code: null, market: 'IL' });
    expect(await store.latest('ses-s1', 'm-s1')).toEqual({ messageId: 'm-s1', channel: 'email', status: 'queued' });
  });

  it('S2 precedence: queued, sent, failed ends failed; the reverse order ends failed too; sent after failed does not downgrade', async () => {
    await rec('ses-s2a', 'm', 'queued');
    await rec('ses-s2a', 'm', 'sent');
    await rec('ses-s2a', 'm', 'failed', 'INVALID_RECIPIENT');
    expect(await store.latest('ses-s2a', 'm')).toEqual({ messageId: 'm', channel: 'email', status: 'failed', failureCode: 'INVALID_RECIPIENT' });
    await rec('ses-s2b', 'm', 'failed', 'INVALID_RECIPIENT');
    await rec('ses-s2b', 'm', 'sent');
    await rec('ses-s2b', 'm', 'queued');
    expect(await store.latest('ses-s2b', 'm')).toEqual({ messageId: 'm', channel: 'email', status: 'failed', failureCode: 'INVALID_RECIPIENT' });
    await rec('ses-s2a', 'm', 'sent');
    expect((await store.latest('ses-s2a', 'm'))?.status).toBe('failed');
    // a lower rank first, then a higher one, upgrades (queued then sent)
    await rec('ses-s2c', 'm', 'queued');
    await rec('ses-s2c', 'm', 'sent');
    expect(await store.latest('ses-s2c', 'm')).toEqual({ messageId: 'm', channel: 'email', status: 'sent' });
  });

  it('S3 equal rank never rewrites: a second failure with another code keeps the first; a replay changes nothing, updated_at included', async () => {
    await rec('ses-s3', 'm', 'failed', 'INVALID_RECIPIENT', NOW);
    await rec('ses-s3', 'm', 'failed', 'UNSUBSCRIBED', LATER);
    expect((await store.latest('ses-s3', 'm'))?.failureCode).toBe('INVALID_RECIPIENT');
    const before = await rows('ses-s3');
    await rec('ses-s3', 'm', 'failed', 'INVALID_RECIPIENT', LATER);
    expect(await rows('ses-s3')).toEqual(before);
    expect(before[0]!.updated_at).toEqual(NOW);
  });

  it('S4 two record calls through Promise.all for one new vendor id leave one external_ref row and one status row (the second writer re-reads; not a race on PGlite)', async () => {
    await Promise.all([rec('ses-s4', 'm', 'sent'), rec('ses-s4', 'm', 'failed', 'INVALID_RECIPIENT')]);
    expect(await refs('ses-s4', 'm')).toHaveLength(1);
    expect(await rows('ses-s4')).toHaveLength(1);
    expect((await store.latest('ses-s4', 'm'))?.status).toBe('failed');
  });

  it('S5 the same vendor id under two providers is two messages', async () => {
    await rec('ses-s5', 'same', 'sent');
    await rec('eum-s5', 'same', 'failed', 'UNSUBSCRIBED');
    expect(await refs('ses-s5', 'same')).not.toEqual(await refs('eum-s5', 'same'));
    expect((await store.latest('ses-s5', 'same'))?.status).toBe('sent');
    expect((await store.latest('eum-s5', 'same'))?.status).toBe('failed');
    expect(await store.forProvider('eum-s5').latest('same')).toEqual({ messageId: 'same', channel: 'email', status: 'failed', failureCode: 'UNSUBSCRIBED' });
  });

  it('S6 latest for an unknown id is undefined; the check constraint refuses failed with no code and sent with one', async () => {
    expect(await store.latest('ses-s6', 'nope')).toBeUndefined();
    const ins = (status: string, code: string | null) =>
      db.query(`insert into ops.notify_delivery (message_ref, provider, channel, status, failure_code, occurred_at, updated_at, market) values (gen_random_uuid(), 'p', 'sms', $1, $2, $3, $3, 'IL')`, [status, code, NOW]);
    await expect(ins('failed', null)).rejects.toThrow(/check/i);
    await expect(ins('sent', 'INVALID_RECIPIENT')).rejects.toThrow(/check/i);
    await ins('failed', 'RATE_LIMITED');
  });

  it('the store refuses a failed record with no code and a code on a non-failed one before it touches the database', async () => {
    await expect(rec('ses-v', 'm', 'failed')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(rec('ses-v', 'm', 'sent', 'INVALID_RECIPIENT')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await refs('ses-v', 'm')).toHaveLength(0);
  });

  it('S8 (T-1426 review) the table holds email and sms only: push and whatsapp answer VALIDATION_FAILED, not a raw check violation, and write no ref and no row', async () => {
    for (const channel of ['push', 'whatsapp'] as const) {
      await expect(store.record({ provider: 'ses-s8', vendorMessageId: `m-${channel}`, channel, status: 'sent', occurredAt: NOW, now: NOW })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(await refs('ses-s8', `m-${channel}`)).toHaveLength(0);
    }
    expect(await rows('ses-s8')).toHaveLength(0);
    // an unlisted value that slips past the types (a parsed event) is refused the same way
    await expect(store.record({ provider: 'ses-s8', vendorMessageId: 'm-x', channel: 'fax' as never, status: 'sent', occurredAt: NOW, now: NOW })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await store.record({ provider: 'ses-s8', vendorMessageId: 'm-sms', channel: 'sms', status: 'sent', occurredAt: NOW, now: NOW });
    expect((await store.latest('ses-s8', 'm-sms'))?.channel).toBe('sms');
  });

  it('S7 source pin: the migration has no column named like to, recipient, email, phone, external_id or payload, and no delete grant', () => {
    const dir = new URL('../../../../db/migrations/ledger/', import.meta.url);
    const files = readdirSync(dir).filter((f) => /^\d{4}_notify_delivery\.sql$/.test(f));
    expect(files).toHaveLength(1);
    const sql = readFileSync(new URL(files[0]!, dir), 'utf8').replace(/--.*$/gm, '');
    const body = /create table ops\.notify_delivery \(([\s\S]*?)\n\);/.exec(sql)?.[1] ?? '';
    const columns = body.split('\n').map((l) => /^\s*([a-z_]+)\s+(?:uuid|text|timestamptz)\b/.exec(l)?.[1]).filter((c): c is string => c !== undefined);
    expect(columns).toEqual(['message_ref', 'provider', 'channel', 'status', 'failure_code', 'occurred_at', 'updated_at', 'market']);
    for (const c of columns) expect(c).not.toMatch(/^(to|recipient|email|phone|external_id|payload)|recipient|email|phone|payload/);
    const grants = sql.split('\n').filter((l) => /^\s*grant\b/i.test(l));
    expect(grants).toEqual(['grant select, insert, update on ops.notify_delivery to club_app;']);
  });
});

// Account erasure (T-1261) on PGlite with the real migrations. TST-WAL-005 and TST-AUTH-005: the closure that reaches `closed` erases the
// member's contact data in the same call when phase1.accountErasure is on; nothing is erased while the closure is refunding or blocked,
// or with the flag off; the function refuses an account that is not closed; the same phone can sign up again as a new party; no erased
// value reaches a log line. The crash and audit-failure cases are in wallet/closure.test.ts; the same function on real Postgres, as
// club_app, is erasure.pg.test.ts.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, Secret } from '@zuz/domain';
import { fixedClock, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { StaticFlags, type FeatureFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { runLoad } from '../wallet/loads.ts';
import { ERASED_CATEGORIES, ERASURE_FLAG } from './erasure.ts';

let db: TestDatabase;
let app: App;
const NOW = new Date('2026-12-08T09:00:00Z');
const gate = { erasure: true };
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

interface Member {
  partyId: string;
  access: string;
  stepUp: string;
  phone: string;
}

async function register(phone: string): Promise<Member> {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Dana' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Dana', response: await device.register(r1.options!) });
  const access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  const stepUp = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
  return { partyId: principal.partyId, access, stepUp, phone };
}

const close = (m: Member, key = 'closure-1') => dispatch(app, { method: 'POST', url: '/v1/me/closure', headers: { authorization: `Bearer ${m.access}`, 'idempotency-key': key, 'x-step-up': m.stepUp }, rawBody: '', now: NOW });
const n = async (sql: string, params: unknown[]) => (await db.query<{ n: number }>(sql, params)).rows[0]!.n;
const count = (table: string, partyId: string) => n(`select count(*)::int as n from identity.${table} where party_id = $1`, [partyId]);
const erasedRows = (partyId: string) => n(`select count(*)::int as n from audit.entry where action = 'account.erased' and subject = $1`, [partyId]);

/** Fills every table the erasure touches (and the ones it keeps) for a member, so a deletion cannot hide behind an empty table. */
async function fill(m: Member): Promise<void> {
  const p = m.partyId;
  await db.query(`insert into identity.member_display_name (party_id, first_name, last_initial, updated_at) values ($1, $2, $3, $4)`, [p, pii.seal('Dana', 'identity.member_display_name.first_name'), pii.seal('L', 'identity.member_display_name.last_initial'), NOW]);
  await db.query(`insert into identity.member_funding_details (party_id, first_name, last_name, email, updated_at) values ($1, $2, $3, $4, $5)`, [p, pii.seal('Dana', 'f'), pii.seal('Levi', 'l'), pii.seal('dana@example.com', 'e'), NOW]);
  await db.query(`insert into identity.recipient_profile (party_id, category, program, israel_connection, updated_at) values ($1, 'volunteer', $2, $3, $4)`, [p, pii.seal('Program X', 'p'), pii.seal('cousin', 'c'), NOW]);
  await db.query(`insert into identity.recipient_profile_history (id, party_id, revision, category, program, recorded_at) values ($1, $2, 1, 'volunteer', $3, $4)`, [crypto.randomUUID(), p, pii.seal('Program X', 'p'), NOW]);
  await db.query(`insert into identity.device (party_id, device_id, first_seen_at, last_seen_at, push_token_sealed) values ($1, 'phone-2', $2, $2, $3) on conflict do nothing`, [p, NOW, pii.seal('push-token-secret', 't')]);
}

const sensitive = async (partyId: string) => (await db.query<{ phone_sealed: Uint8Array; phone_index: Uint8Array; erased_at: Date | null; status: string }>(`select phone_sealed, phone_index, erased_at, status::text from identity.user_account where party_id = $1`, [partyId])).rows[0]!;
const sealedPhone = (phone: string) => pii.index(phone, 'identity.user_account.phone');

beforeAll(async () => {
  db = await createTestDatabase();
  const host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  const base = new StaticFlags(undefined, { 'wallet.enabled': true, [ERASURE_FLAG]: true });
  const flags: FeatureFlags = { isOn: (k) => (k === ERASURE_FLAG ? gate.erasure : base.isOn(k)), keys: () => base.keys() };
  app = createApp({ db, registry: host.registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags, pii, identity: new PostgresIdentityRepository(db, pii) });
}, 60_000);
afterAll(async () => db.close());

describe('TST-WAL-005 / TST-AUTH-005: erasure at closure (T-1261)', () => {
  it('the closure that reaches closed erases every listed item, keeps the rest, and writes one account.erased row naming categories only', async () => {
    const m = await register('+12125550601');
    await fill(m);
    const history = await count('recipient_profile_history', m.partyId);
    expect(await count('passkey', m.partyId)).toBe(1);
    expect(await count('device', m.partyId)).toBeGreaterThanOrEqual(2);
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'info')];

    const r = await close(m);
    expect(r.body).toMatchObject({ state: 'closed' });

    const u = await sensitive(m.partyId);
    expect(u.status).toBe('closed');
    expect(u.erased_at).not.toBeNull();
    expect(Buffer.from(u.phone_index).equals(app.services.erasure.tombstone(m.partyId))).toBe(true);
    expect(Buffer.from(u.phone_index).equals(sealedPhone(m.phone))).toBe(false);
    expect(pii.open(u.phone_sealed, 'identity.user_account.phone')).toBe('');
    for (const t of ['member_display_name', 'member_funding_details', 'recipient_profile', 'passkey', 'device']) expect(await count(t, m.partyId), t).toBe(0);
    expect(await n(`select count(*)::int as n from identity.session where party_id = $1 and revoked_at is null`, [m.partyId])).toBe(0);
    // Kept: the insert-only profile history stays until the owner answers.
    expect(await count('recipient_profile_history', m.partyId)).toBe(history);

    const rows = (await db.query<{ payload: { categories: string[] }; actor_id: string }>(`select payload, actor_id from audit.entry where action = 'account.erased' and subject = $1`, [m.partyId])).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toEqual({ categories: [...ERASED_CATEGORIES] });
    const serialised = JSON.stringify(rows) + JSON.stringify(logs.map((l) => l.mock.calls));
    for (const secret of [m.phone, 'Dana', 'dana@example.com', 'Program X', 'push-token-secret']) expect(serialised).not.toContain(secret);
    for (const l of logs) l.mockRestore();

    // The sessions are revoked, so a repeat over HTTP is refused; the service, called again, changes nothing and still answers closed.
    expect((await close(m, 'closure-2')).status).toBe(401);
    expect((await app.services.closure.close(m.partyId, NOW)).state).toBe('closed');
    expect(await erasedRows(m.partyId)).toBe(1);
  });

  it('the same phone signs up again afterwards as a new party', async () => {
    const m = await register('+12125550602');
    await close(m);
    const again = await register('+12125550602');
    expect(again.partyId).not.toBe(m.partyId);
    expect(await count('passkey', again.partyId)).toBe(1);
  });

  it('nothing is erased while the closure is blocked or refunding', async () => {
    const m = await register('+12125550603');
    await fill(m);
    await runLoad(app.services.loads, { payerPartyId: m.partyId, memberPartyId: m.partyId, method: 'card', amount: money(1_500n, 'USD'), paymentMethodId: 'pm_norefund' }, `load-${m.partyId}`, NOW);
    expect((await close(m)).body).not.toMatchObject({ state: 'closed' });
    const u = await sensitive(m.partyId);
    expect(u.status).not.toBe('closed');
    expect(u.erased_at).toBeNull();
    expect(Buffer.from(u.phone_index).equals(sealedPhone(m.phone))).toBe(true);
    expect(await count('member_display_name', m.partyId)).toBe(1);
    expect(await count('passkey', m.partyId)).toBe(1);
    expect(await erasedRows(m.partyId)).toBe(0);
  });

  it('with the flag off, closing erases nothing (today\'s behaviour)', async () => {
    gate.erasure = false;
    try {
      const m = await register('+12125550604');
      await fill(m);
      expect((await close(m)).body).toMatchObject({ state: 'closed' });
      const u = await sensitive(m.partyId);
      expect(u.erased_at).toBeNull();
      expect(Buffer.from(u.phone_index).equals(sealedPhone(m.phone))).toBe(true);
      expect(await count('member_display_name', m.partyId)).toBe(1);
      expect(await count('recipient_profile', m.partyId)).toBe(1);
      expect(await count('passkey', m.partyId)).toBe(1);
      expect(await erasedRows(m.partyId)).toBe(0);
    } finally {
      gate.erasure = true;
    }
  });

  it('the function refuses an account that is not closed, and changes nothing', async () => {
    const m = await register('+12125550605');
    await fill(m);
    await expect(app.services.erasure.eraseClosed(m.partyId, NOW)).rejects.toThrow(/not closed/);
    const u = await sensitive(m.partyId);
    expect(u.status).not.toBe('closed');
    expect(u.erased_at).toBeNull();
    expect(await count('member_display_name', m.partyId)).toBe(1);
    expect(await erasedRows(m.partyId)).toBe(0);
    await expect(db.query(`select identity.erase_closed_party($1, $2, $3)`, [crypto.randomUUID(), Buffer.alloc(32), Buffer.alloc(0)])).rejects.toThrow(/no such account/);
  });

  it('the function answers false for an account already erased, and the service writes no second audit row', async () => {
    const m = await register('+12125550606');
    await close(m);
    expect(await app.services.erasure.eraseClosed(m.partyId, NOW)).toBe(false);
    expect(await erasedRows(m.partyId)).toBe(1);
  });
});

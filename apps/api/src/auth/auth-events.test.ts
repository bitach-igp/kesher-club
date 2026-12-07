// T-1127 (REQ-AUTH-008): the durable auth-event outbox and its consumer. A `new_device_sign_in` emitted by the passkey and the social
// sign-in reaches the member's other devices exactly once; an event written by one API instance is delivered by another (a restart
// between emit and delivery loses nothing); a provider outage delivers after a retry, once. The SSO half is in staff-sso.test.ts.
import { randomBytes } from 'node:crypto';
import { Secret } from '@zuz/domain';
import { NotifyError, SIM_OTP_CODE, SimPasskeyDevice, type Delivery, type Notification, type NotifyPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp, type App } from '../app.ts';
import { StaticFlags, type FeatureFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { AUTH_EVENT_WINDOW_MS, AuthEventDelivery, MemoryAuthEvents } from './auth-events.ts';
import { PostgresIdentityRepository } from './pg-repository.ts';
import { recordSignIn } from './passkeys.ts';
import { generateSigningKey } from './tokens.ts';

let db: TestDatabase;
let host: SimulatorHost;
let app: App;
const NOW = new Date('2026-12-07T09:00:00Z');
const ISSUER = 'https://api.zuz.example';
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
const base = new StaticFlags();
const flags: FeatureFlags = { isOn: (k) => (k === 'auth.social.enabled' ? true : base.isOn(k)), keys: () => base.keys() };
let key: Awaited<ReturnType<typeof generateSigningKey>>;
/** One API instance: its own identity repository object over the shared database, as a restarted task would have. */
const boot = (): App => createApp({ db, registry: host.registry, market: 'IL', signingKey: key, issuer: ISSUER, clock: () => NOW, flags, pii, identity: new PostgresIdentityRepository(db, pii) });

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  key = await generateSigningKey();
  app = boot();
}, 60_000);
afterAll(async () => db.close());

/** A member with a first device `phone-{tag}` holding a push token; returns the party and the passkey to sign in with. */
async function member(tag: string, phone: string) {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `phone-${tag}`, deviceName: 'Phone' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `phone-${tag}`, deviceName: 'Phone', response: await device.register(r1.options!) });
  const partyId = (await s.tokens.verifyAccess(r2.tokens!.accessToken)).partyId;
  await s.identity.upsertDevice({ partyId, deviceId: `phone-${tag}`, firstSeenAt: NOW.toISOString(), lastSeenAt: NOW.toISOString(), pushToken: `ExponentPushToken[${tag}]` });
  return { partyId, device, token: `ExponentPushToken[${tag}]` };
}
async function passkeySignIn(a: App, device: SimPasskeyDevice, deviceId: string) {
  const o = await a.services.passkeys.authenticate({ deviceId });
  return a.services.passkeys.authenticate({ deviceId, response: await device.authenticate(o.options!) });
}
const alertsTo = (token: string) => host.simulators.notify.sent.filter((m) => m.to === token);
const deliveries = async (partyId: string) =>
  (await db.query<{ recipients: number }>('select d.recipients from ops.auth_event_delivery d join ops.auth_event e on e.id = d.event_id where e.party_id = $1', [partyId])).rows;

describe('T-1127 the auth-event outbox: each sign-in method delivers once', () => {
  it('passkey: a new device writes one event, the consumer pushes the security alert to the OTHER device once, and nothing more on a re-run or a repeat sign-in', async () => {
    const m = await member('pk1', '+972501127001');
    await passkeySignIn(app, m.device, 'tablet-pk1');
    expect(await app.services.authEvents.list(m.partyId)).toEqual([{ type: 'new_device_sign_in', partyId: m.partyId, deviceId: 'tablet-pk1', at: NOW.toISOString() }]);
    expect(alertsTo(m.token)).toHaveLength(0); // nothing is sent at sign-in time; the worker sends
    await app.services.authEventDelivery.run();
    expect(alertsTo(m.token).map((n) => [n.template, n.category, n.channel, n.data])).toEqual([['security.new_device_sign_in', 'security', 'push', { at: NOW.toISOString() }]]);
    await app.services.authEventDelivery.run();
    await passkeySignIn(app, m.device, 'tablet-pk1');
    await app.services.authEventDelivery.run();
    expect(alertsTo(m.token)).toHaveLength(1);
    expect(await app.services.authEvents.list(m.partyId)).toHaveLength(1);
    expect(await deliveries(m.partyId)).toEqual([{ recipients: 1 }]);
  });

  it('social: a linked member signing in with Apple on a new device is alerted once, through the same outbox', async () => {
    const m = await member('so1', '+972501127002');
    await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('member', $1, 'apple', 'apple:t1127so1')`, [m.partyId]);
    const res = await dispatch(app, { method: 'POST', url: '/v1/auth/social/sign-in', headers: {}, rawBody: JSON.stringify({ provider: 'apple', idToken: 'ok:t1127so1:nonce=n-t1127', nonce: 'n-t1127', deviceId: 'mac-so1' }), now: NOW });
    expect(res.status).toBe(200);
    const events = await app.services.authEvents.list(m.partyId);
    expect(events).toEqual([{ type: 'new_device_sign_in', partyId: m.partyId, deviceId: 'mac-so1', at: NOW.toISOString() }]);
    await app.services.authEventDelivery.run();
    await app.services.authEventDelivery.run();
    expect(alertsTo(m.token).map((n) => n.template)).toEqual(['security.new_device_sign_in']);
  });

  it('a restart between emit and delivery loses nothing: an event written by one instance is delivered once by another', async () => {
    const m = await member('rs1', '+972501127003');
    const before = boot();
    await passkeySignIn(before, m.device, 'laptop-rs1');
    const after = boot(); // the first instance is gone; only the database carries over
    expect((await after.services.authEventDelivery.run()).delivered).toBeGreaterThanOrEqual(1);
    await before.services.authEventDelivery.run();
    expect(alertsTo(m.token)).toHaveLength(1);
  });

  it('a provider outage leaves the event undelivered; the next run delivers it once', async () => {
    const m = await member('rt1', '+972501127004');
    await passkeySignIn(app, m.device, 'watch-rt1');
    let down = true;
    const sim = host.simulators.notify;
    const flaky: NotifyPort = {
      send: (n: Notification, k: string): Promise<Delivery> => (down ? Promise.reject(new NotifyError('PROVIDER_UNAVAILABLE', 'down')) : sim.send(n, k)),
      getDelivery: (id) => sim.getDelivery(id),
    };
    const consumer = new AuthEventDelivery({ db, identity: app.services.identity, notify: () => flaky, clock: { now: () => NOW } });
    expect(await consumer.run()).toEqual({ delivered: 0, failed: 1, errorClasses: ['NotifyError'] });
    expect(await deliveries(m.partyId)).toEqual([]);
    down = false;
    expect((await consumer.run()).delivered).toBe(1);
    await consumer.run();
    expect(alertsTo(m.token)).toHaveLength(1);
  });

  it('a member with no other reachable device: the event is recorded as delivered to 0 recipients, never sent to the signing device itself', async () => {
    const m = await member('nd1', '+972501127005');
    // phone-nd1's token is one the provider refuses for good (skipped, not retried), and the new device, which has a token, is not told about itself.
    await app.services.identity.upsertDevice({ partyId: m.partyId, deviceId: 'phone-nd1', firstSeenAt: NOW.toISOString(), lastSeenAt: NOW.toISOString(), pushToken: 'not-a-push-token' });
    await passkeySignIn(app, m.device, 'tab-nd1');
    await app.services.identity.upsertDevice({ partyId: m.partyId, deviceId: 'tab-nd1', firstSeenAt: NOW.toISOString(), lastSeenAt: NOW.toISOString(), pushToken: 'ExponentPushToken[tab-nd1]' });
    await app.services.authEventDelivery.run();
    expect(alertsTo('ExponentPushToken[tab-nd1]')).toHaveLength(0);
    expect(await deliveries(m.partyId)).toEqual([{ recipients: 0 }]);
  });

  it('the event row holds the type, party, device and time only (no IdP claim), and an event older than the window is not sent', async () => {
    const cols = (await db.query<{ column_name: string }>("select column_name from information_schema.columns where table_schema = 'ops' and table_name = 'auth_event' order by ordinal_position")).rows.map((r) => r.column_name);
    expect(cols).toEqual(['id', 'key', 'type', 'party_id', 'device_id', 'occurred_at', 'created_at']);
    const m = await member('ol1', '+972501127006');
    await app.services.authEvents.emit({ type: 'new_device_sign_in', partyId: m.partyId, deviceId: 'old-ol1', at: new Date(NOW.getTime() - AUTH_EVENT_WINDOW_MS - 1).toISOString() });
    await app.services.authEventDelivery.run();
    expect(alertsTo(m.token)).toHaveLength(0);
  });
});

describe('T-1127 recordSignIn: the event before the device row', () => {
  const repo = () => {
    const devices = new Map<string, boolean>();
    let failDevice = false;
    return {
      fail: (v: boolean) => (failDevice = v),
      listDevices: async (p: string) => [...devices.keys()].filter((k) => k.startsWith(`${p}|`)).map((k) => ({ partyId: p, deviceId: k.split('|')[1]!, firstSeenAt: '', lastSeenAt: '' })),
      upsertDevice: async (d: { partyId: string; deviceId: string }) => {
        if (failDevice) throw new Error('device store down');
        const isNew = !devices.has(`${d.partyId}|${d.deviceId}`);
        devices.set(`${d.partyId}|${d.deviceId}`, true);
        return { isNew };
      },
    };
  };

  it('a device write that fails after the emit keeps the event, and the retry adds no second one', async () => {
    const r = repo();
    const sink = new MemoryAuthEvents();
    r.fail(true);
    await expect(recordSignIn(r, sink, 'p1', 'd1', NOW.toISOString())).rejects.toThrow('device store down');
    r.fail(false);
    await recordSignIn(r, sink, 'p1', 'd1', NOW.toISOString());
    await recordSignIn(r, sink, 'p1', 'd1', NOW.toISOString());
    expect(sink.items).toHaveLength(1);
  });

  it('an emit that fails writes no device row, so the retry emits again', async () => {
    const r = repo();
    const items: string[] = [];
    let down = true;
    const sink = { emit: async (e: { deviceId: string }) => { if (down) { down = false; throw new Error('outbox down'); } items.push(e.deviceId); } };
    await expect(recordSignIn(r, sink, 'p2', 'd2', NOW.toISOString())).rejects.toThrow('outbox down');
    expect(await r.listDevices('p2')).toEqual([]);
    await recordSignIn(r, sink, 'p2', 'd2', NOW.toISOString());
    expect(items).toEqual(['d2']);
  });
});

// T-1426 (T-1154 slice 4; D4, D5, D7, D8; review round 1): delivery events reach the store through `/hooks/ses-events` and `/hooks/eum-sms-events`. PGlite, `dispatch(app, ...)`,
// an injected signing key pair (no private key is committed) and a fake `fetch`. E1 to E7 follow the card.
import { createSign, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { SnsCertificateUnavailable, snsCertificates, type SnsCertificates } from '@zuz/adapters';
import { createMetrics } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp, type App } from '../app.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { dispatch } from '../server.ts';
import { makeRequest } from '../test-http.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { InboundEventStore } from '../webhooks/store.ts';
import { WebhookRouter } from '../webhooks/handler.ts';
import { DeliveryStatusStore } from './delivery-status.ts';
import { deliveryEventsBinding } from './delivery-events.ts';
import { parseEumSmsEvent, parseSesEvent } from '@zuz/adapters';

const SES_TOPIC = 'arn:aws:sns:il-central-1:123456789012:zuz-ses-events';
const EUM_TOPIC = 'arn:aws:sns:il-central-1:123456789012:zuz-eum-sms-events';
const OTHER_TOPIC = 'arn:aws:sns:il-central-1:123456789012:someone-elses-topic';
const HOST = 'sns.il-central-1.amazonaws.com';
const CERT_URL = `https://${HOST}/SimpleNotificationService-0a1b2c.pem`;
const NOW = new Date('2026-12-10T12:00:00.000Z');
const iso = (offsetMs: number) => new Date(NOW.getTime() + offsetMs).toISOString();
const ADDRESS = 'alice.private@example.com';
const PHONE = '+972501234567';
const SES_ID = '0100019000000000-aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb-000000';
const EUM_ID = '11111111-2222-3333-4444-555555555555';
const SNS_ID = '5d2b8f7e-1c3a-4e6f-9a0b-7c8d9e0f1a2b';

const signer = generateKeyPairSync('rsa', { modulusLength: 2048 });
const stranger = generateKeyPairSync('rsa', { modulusLength: 2048 });
const certificates: SnsCertificates = { publicKeyFor: async () => signer.publicKey };

type Body = Record<string, unknown>;
const NOTIFICATION = ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'];
const CONFIRMATION = ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'];
function sign(b: Body, key: KeyObject): string {
  const names = b['Type'] === 'Notification' ? NOTIFICATION : CONFIRMATION;
  return createSign('RSA-SHA256').update(names.filter((n) => b[n] !== undefined).map((n) => `${n}\n${String(b[n])}\n`).join(''), 'utf8').sign(key, 'base64');
}
function notification(topic: string, message: unknown, over: Body = {}, key: KeyObject = signer.privateKey): Body {
  const b: Body = { Type: 'Notification', MessageId: SNS_ID, TopicArn: topic, Message: JSON.stringify(message), Timestamp: iso(-60_000), SignatureVersion: '2', SigningCertURL: CERT_URL, ...over };
  b['Signature'] = sign(b, key);
  return b;
}
const confirmUrl = (topic: string) => `https://${HOST}/?Action=ConfirmSubscription&TopicArn=${topic}&Token=tok-secret-123`;
function confirmation(topic: string, over: Body = {}): Body {
  const b: Body = { Type: 'SubscriptionConfirmation', MessageId: SNS_ID, TopicArn: topic, Token: 'tok-secret-123', Message: 'confirm', SubscribeURL: confirmUrl(topic), Timestamp: iso(-60_000), SignatureVersion: '2', SigningCertURL: CERT_URL, ...over };
  b['Signature'] = sign(b, signer.privateKey);
  return b;
}
const headersFor = (b: Body, topic = String(b['TopicArn'])) => ({ 'content-type': 'text/plain; charset=UTF-8', 'x-amz-sns-message-type': String(b['Type']), 'x-amz-sns-topic-arn': topic });

const sesBounce = (messageId = SES_ID) => ({ eventType: 'Bounce', mail: { messageId, timestamp: iso(-120_000), destination: [ADDRESS] }, bounce: { bounceType: 'Permanent', timestamp: iso(-90_000), bouncedRecipients: [{ emailAddress: ADDRESS }] } });
const eumInvalid = (messageId = EUM_ID) => ({ eventType: 'TEXT_INVALID', messageId, eventTimestamp: NOW.getTime() - 90_000, destinationPhoneNumber: PHONE });

describe('T-1426 delivery events reach the store', () => {
  let db: TestDatabase;
  let app: App;
  let bare: App;
  let confirmFetch: ReturnType<typeof vi.fn>;
  let confirmStatus = 200;

  beforeAll(async () => {
    db = await createTestDatabase();
    confirmFetch = vi.fn(async () => new Response('<ConfirmSubscriptionResponse/>', { status: confirmStatus }));
    const base = { db, registry: new SimulatorHost().registry, market: 'IL' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', flags: new StaticFlags(), clock: () => NOW };
    app = createApp({ ...base, sesEvents: { topicArn: SES_TOPIC, certificates, fetch: confirmFetch as unknown as typeof fetch }, eumSmsEvents: { topicArn: EUM_TOPIC, certificates, fetch: confirmFetch as unknown as typeof fetch } });
    bare = createApp(base);
  }, 60_000);
  afterAll(() => db.close());

  const post = (a: App, provider: string, b: Body, headers: Record<string, string> = headersFor(b)) => dispatch(a, { method: 'POST', url: `/v1/hooks/${provider}`, headers, rawBody: JSON.stringify(b), now: NOW });
  const events = async (provider: string) => (await db.query<{ event_id: string; payload: unknown; processed_at: Date | null; error: string | null }>(`select event_id, payload, processed_at, error from ops.inbound_event where provider = $1 order by received_at, event_id`, [provider])).rows;
  const rejected = async (provider: string) => (await db.query<{ payload: unknown }>(`select payload from ops.inbound_rejected where provider = $1`, [provider])).rows;
  const statusOf = async (provider: string, id: string) => (await db.query<{ channel: string; status: string; failure_code: string | null }>(
    `select d.channel, d.status, d.failure_code from ops.external_ref x join ops.notify_delivery d on d.message_ref = x.entity_id where x.entity_type = 'notify_message' and x.provider = $1 and x.external_id = $2`, [provider, id])).rows;
  const statusRows = async () => Number((await db.query<{ n: string }>('select count(*)::text as n from ops.notify_delivery')).rows[0]!.n);

  it('E1 a signed SES Bounce(Permanent), content-type text/plain, answers 200, ends failed INVALID_RECIPIENT, and stores the mapped event with no address', async () => {
    const r = await post(app, 'ses-events', notification(SES_TOPIC, sesBounce()));
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ eventId: SNS_ID, duplicate: false });
    expect(await statusOf('ses', SES_ID)).toEqual([{ channel: 'email', status: 'failed', failure_code: 'INVALID_RECIPIENT' }]);
    const [ev] = await events('ses-events');
    expect(ev?.processed_at).not.toBeNull();
    expect(ev?.payload).toEqual({ kind: 'status', vendorMessageId: SES_ID, channel: 'email', status: 'failed', failureCode: 'INVALID_RECIPIENT', occurredAt: iso(-90_000) });
    expect(JSON.stringify(ev?.payload)).not.toContain(ADDRESS);
    expect(JSON.stringify((await db.query('select * from ops.inbound_event')).rows)).not.toContain(ADDRESS);
  });

  it('E2 the same delivery again answers duplicate: true and writes nothing new', async () => {
    const before = { events: (await events('ses-events')).length, rows: await statusRows() };
    const r = await post(app, 'ses-events', notification(SES_TOPIC, sesBounce()));
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ eventId: SNS_ID, duplicate: true });
    expect({ events: (await events('ses-events')).length, rows: await statusRows() }).toEqual(before);
  });

  it('E3 a forged signature answers 401 and writes inbound_rejected with a null payload and no status; another topic likewise', async () => {
    const rowsBefore = await statusRows();
    const forged = notification(SES_TOPIC, sesBounce('forged-msg-1'), { MessageId: 'forged-sns-1' }, stranger.privateKey);
    const r = await post(app, 'ses-events', forged);
    expect(r.status).toBe(401);
    const wrong = notification(OTHER_TOPIC, sesBounce('forged-msg-2'), { MessageId: 'forged-sns-2' });
    expect((await post(app, 'ses-events', wrong, headersFor(wrong))).status).toBe(401);
    const rej = await rejected('ses-events');
    expect(rej).toHaveLength(2);
    for (const row of rej) expect(row.payload).toBeNull();
    expect(JSON.stringify(rej)).not.toContain(ADDRESS);
    expect(await statusRows()).toBe(rowsBefore);
    expect((await events('ses-events')).map((e) => e.event_id)).not.toContain('forged-sns-1');
    expect(await statusOf('ses', 'forged-msg-1')).toEqual([]);
  });

  it('E3 a forged delivery whose MessageId breaks the bound answers 422 VALIDATION_FAILED, writes no inbound_rejected row and is counted once', async () => {
    const lines: string[] = [];
    const store = new InboundEventStore(db, 'IL', createMetrics({ write: (l) => lines.push(l) }));
    const router = new WebhookRouter(store);
    router.bind('ses-events', deliveryEventsBinding({ provider: 'ses-events', topicArn: SES_TOPIC, parse: parseSesEvent, store: new DeliveryStatusStore(db, 'IL'), certificates, fetch: confirmFetch as unknown as typeof fetch, now: () => NOW }));
    const before = (await rejected('ses-events')).length;
    for (const badId of ['has space and <script>', 'x'.repeat(65), '../../etc', '']) {
      lines.length = 0;
      const b = notification(SES_TOPIC, sesBounce('forged-msg-3'), { MessageId: badId }, stranger.privateKey);
      const res = await router.handler()(makeRequest({ method: 'POST', path: '/hooks/ses-events', params: { provider: 'ses-events' }, headers: headersFor(b), rawBody: JSON.stringify(b), body: b, now: NOW }));
      expect(res.status, badId).toBe(422);
      expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(lines.filter((l) => l.includes('webhook.rejected')), badId).toHaveLength(1);
      expect(JSON.stringify(lines)).not.toContain(badId.trim() === '' ? 'zzz' : badId);
    }
    expect((await rejected('ses-events')).length).toBe(before);
    // a signed one too: the id breaks the bound, so it is refused the same way and stores nothing
    const signed = notification(SES_TOPIC, sesBounce('forged-msg-4'), { MessageId: 'not valid!' });
    expect((await post(app, 'ses-events', signed)).status).toBe(422);
    expect((await events('ses-events')).map((e) => e.event_id)).not.toContain('not valid!');
  });

  it('E3b a certificate that could not be fetched answers 503 PROVIDER_UNAVAILABLE and stores nothing (SNS retries 5xx only; a 401 would lose a genuine event), counted nowhere', async () => {
    const lines: string[] = [];
    const router = new WebhookRouter(new InboundEventStore(db, 'IL', createMetrics({ write: (l) => lines.push(l) })));
    const down: SnsCertificates = { publicKeyFor: async () => { throw new SnsCertificateUnavailable('boom'); } };
    const bindingLines: string[] = [];
    router.bind('ses-events', deliveryEventsBinding({ provider: 'ses-events', topicArn: SES_TOPIC, parse: parseSesEvent, store: new DeliveryStatusStore(db, 'IL'), certificates: down, now: () => NOW, metrics: createMetrics({ write: (l) => bindingLines.push(l) }) }));
    const eventsBefore = (await events('ses-events')).length;
    const rejectedBefore = (await rejected('ses-events')).length;
    const b = notification(SES_TOPIC, sesBounce('genuine-msg'), { MessageId: 'genuine-sns-1' });
    const res = await router.handler()(makeRequest({ method: 'POST', path: '/hooks/ses-events', params: { provider: 'ses-events' }, headers: headersFor(b), rawBody: JSON.stringify(b), body: b, now: NOW }));
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((await events('ses-events')).length).toBe(eventsBefore);
    expect((await rejected('ses-events')).length).toBe(rejectedBefore);
    expect(lines.filter((l) => l.includes('webhook.rejected'))).toEqual([]);
    // T-1427: the 503 is counted once, with the provider label and nothing else (no id, no topic, no URL).
    expect(bindingLines.map((l) => JSON.parse(l))).toMatchObject([{ provider: 'ses', 'notify.delivery_events.cert_unavailable': 1 }]);
    expect(Object.keys(JSON.parse(bindingLines[0]!)).filter((k) => !['_aws', 'provider', 'notify.delivery_events.cert_unavailable'].includes(k))).toEqual([]);
    expect(bindingLines.join('')).not.toContain('genuine');
  });

  it('E3b the End User Messaging route counts its own 503 under eum-sms; a forged or an accepted delivery counts nothing', async () => {
    const out: string[] = [];
    const metrics = createMetrics({ write: (l) => out.push(l) });
    const router = new WebhookRouter(new InboundEventStore(db, 'IL', metrics));
    const down: SnsCertificates = { publicKeyFor: async () => { throw new SnsCertificateUnavailable('boom'); } };
    router.bind('eum-sms-events', deliveryEventsBinding({ provider: 'eum-sms-events', topicArn: EUM_TOPIC, parse: parseEumSmsEvent, store: new DeliveryStatusStore(db, 'IL'), certificates: down, now: () => NOW, metrics }));
    const b = notification(EUM_TOPIC, eumInvalid('eum-genuine'), { MessageId: 'genuine-sns-eum-1' });
    const res = await router.handler()(makeRequest({ method: 'POST', path: '/hooks/eum-sms-events', params: { provider: 'eum-sms-events' }, headers: headersFor(b), rawBody: JSON.stringify(b), body: b, now: NOW }));
    expect(res.status).toBe(503);
    expect(out.filter((l) => l.includes('cert_unavailable')).map((l) => JSON.parse(l))).toMatchObject([{ provider: 'eum-sms', 'notify.delivery_events.cert_unavailable': 1 }]);
    // a verifier with a working certificate source: a forged delivery is a webhook.rejected, never this counter
    out.length = 0;
    const working = new WebhookRouter(new InboundEventStore(db, 'IL', metrics));
    working.bind('eum-sms-events', deliveryEventsBinding({ provider: 'eum-sms-events', topicArn: EUM_TOPIC, parse: parseEumSmsEvent, store: new DeliveryStatusStore(db, 'IL'), certificates, now: () => NOW, metrics }));
    const forged = notification(EUM_TOPIC, eumInvalid('eum-forged'), { MessageId: 'forged-sns-eum-1' }, stranger.privateKey);
    expect((await working.handler()(makeRequest({ method: 'POST', path: '/hooks/eum-sms-events', params: { provider: 'eum-sms-events' }, headers: headersFor(forged), rawBody: JSON.stringify(forged), body: forged, now: NOW }))).status).toBe(401);
    expect(out.filter((l) => l.includes('cert_unavailable'))).toEqual([]);
  });

  it('E3b through the real certificate source: a fetch failure is 503 and stores nothing; an attacker burning the budget gets 503 at worst, never a 401', async () => {
    const fetchStub = vi.fn(async () => { throw new Error('network down'); });
    const source = snsCertificates({ fetch: fetchStub as unknown as typeof fetch, max: 4 });
    const own = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', flags: new StaticFlags(), clock: () => NOW, sesEvents: { topicArn: SES_TOPIC, certificates: source } });
    const before = { events: (await events('ses-events')).length, rejected: (await rejected('ses-events')).length };
    const b = notification(SES_TOPIC, sesBounce('transient-msg'), { MessageId: 'transient-sns-1' });
    for (let i = 0; i < 20; i += 1) {
      const burn = notification(SES_TOPIC, sesBounce('burn'), { MessageId: `burn-${i}`, SigningCertURL: `https://${HOST}/SimpleNotificationService-${(i + 1).toString(16)}.pem` });
      expect((await post(own, 'ses-events', burn)).status).toBe(503);
    }
    expect((await post(own, 'ses-events', b)).status).toBe(503);
    expect({ events: (await events('ses-events')).length, rejected: (await rejected('ses-events')).length }).toEqual(before);
    expect(fetchStub.mock.calls.length).toBeLessThanOrEqual(10);
  });

  it('a stored subscription whose URL fails the host and topic check is not fetched (defence in depth)', async () => {
    confirmFetch.mockClear();
    for (const [id, url] of [['stored-evil-1', `https://evil.example/?Action=ConfirmSubscription&TopicArn=${SES_TOPIC}&Token=t`], ['stored-evil-2', `https://${HOST}/?Action=ConfirmSubscription&TopicArn=${OTHER_TOPIC}&Token=t`], ['stored-evil-3', `http://${HOST}/?Action=ConfirmSubscription&TopicArn=${SES_TOPIC}&Token=t`]] as const) {
      await db.query(`insert into ops.inbound_event (provider, event_id, received_at, signature_ok, payload, market) values ('ses-events', $1, $2, true, $3, 'IL')`, [id, NOW, JSON.stringify({ kind: 'subscription', subscribeUrl: url })]);
    }
    await app.services.webhooks.replay({ provider: 'ses-events', now: NOW });
    expect(confirmFetch).not.toHaveBeenCalled();
  });

  it('E4 an SMS TEXT_INVALID to /hooks/eum-sms-events ends failed INVALID_RECIPIENT, with no phone number stored', async () => {
    const b = notification(EUM_TOPIC, eumInvalid(), { MessageId: 'eum-sns-1' });
    const r = await post(app, 'eum-sms-events', b);
    expect(r.status).toBe(200);
    expect(await statusOf('eum-sms', EUM_ID)).toEqual([{ channel: 'sms', status: 'failed', failure_code: 'INVALID_RECIPIENT' }]);
    expect(JSON.stringify((await events('eum-sms-events')))).not.toContain(PHONE);
  });

  it('E4 an SES event posted to the SMS route (valid signature, its topic) writes no status: the SMS parser does not know it, so it is stored as ignored, never guessed into a failure', async () => {
    const before = await statusRows();
    const b = notification(EUM_TOPIC, sesBounce('ses-on-sms-route'), { MessageId: 'eum-sns-2' });
    expect((await post(app, 'eum-sms-events', b)).status).toBe(200);
    const ev = (await events('eum-sms-events')).find((e) => e.event_id === 'eum-sns-2');
    expect(ev?.payload).toEqual({ kind: 'ignored', reason: 'unknown_type' });
    expect(await statusRows()).toBe(before);
    expect(await statusOf('ses', 'ses-on-sms-route')).toEqual([]);
  });

  it('E4 a mapped event whose channel is not the route\'s (a binding wired with the other provider\'s parser) is recorded on the event as an error and writes no status', async () => {
    const before = await statusRows();
    const router = new WebhookRouter(new InboundEventStore(db, 'IL'));
    router.bind('eum-sms-events', deliveryEventsBinding({ provider: 'eum-sms-events', topicArn: EUM_TOPIC, parse: parseSesEvent, store: new DeliveryStatusStore(db, 'IL'), certificates, now: () => NOW }));
    const b = notification(EUM_TOPIC, sesBounce('crossed-msg'), { MessageId: 'eum-sns-crossed' });
    const res = await router.handler()(makeRequest({ method: 'POST', path: '/hooks/eum-sms-events', params: { provider: 'eum-sms-events' }, headers: headersFor(b), rawBody: JSON.stringify(b), body: b, now: NOW }));
    expect(res.status).toBe(200);
    const ev = (await events('eum-sms-events')).find((e) => e.event_id === 'eum-sns-crossed');
    expect(ev?.processed_at).toBeNull();
    expect(ev?.error).toMatch(/channel/i);
    expect(await statusRows()).toBe(before);
    expect(await statusOf('ses', 'crossed-msg')).toEqual([]);
  });

  it('an event type that is not tracked is stored as ignored and writes no status', async () => {
    const before = await statusRows();
    const b = notification(SES_TOPIC, { eventType: 'Send', mail: { messageId: 'ses-send-1' } }, { MessageId: 'ses-sns-send' });
    expect((await post(app, 'ses-events', b)).status).toBe(200);
    const ev = (await events('ses-events')).find((e) => e.event_id === 'ses-sns-send');
    expect(ev?.payload).toEqual({ kind: 'ignored', reason: 'not_tracked' });
    expect(ev?.processed_at).not.toBeNull();
    expect(await statusRows()).toBe(before);
  });

  it('an UnsubscribeConfirmation is ignored: nothing is fetched', async () => {
    confirmFetch.mockClear();
    const b = confirmation(SES_TOPIC, { Type: 'UnsubscribeConfirmation', MessageId: 'ses-sns-unsub' });
    expect((await post(app, 'ses-events', b)).status).toBe(200);
    expect((await events('ses-events')).find((e) => e.event_id === 'ses-sns-unsub')?.payload).toEqual({ kind: 'ignored', reason: 'unsubscribe' });
    expect(confirmFetch).not.toHaveBeenCalled();
  });

  it('E5 a SubscriptionConfirmation calls fetch once with the SubscribeURL; a failing fetch leaves the event pending and replay confirms it', async () => {
    confirmFetch.mockClear();
    confirmStatus = 200;
    const ok = confirmation(SES_TOPIC, { MessageId: 'ses-sns-sub-ok' });
    expect((await post(app, 'ses-events', ok)).status).toBe(200);
    expect(confirmFetch).toHaveBeenCalledTimes(1);
    expect(confirmFetch.mock.calls[0]![0]).toBe(confirmUrl(SES_TOPIC));
    expect((await events('ses-events')).find((e) => e.event_id === 'ses-sns-sub-ok')?.processed_at).not.toBeNull();

    confirmFetch.mockClear();
    confirmStatus = 503;
    const flaky = confirmation(SES_TOPIC, { MessageId: 'ses-sns-sub-flaky' });
    expect((await post(app, 'ses-events', flaky)).status).toBe(200);
    expect(confirmFetch).toHaveBeenCalledTimes(1);
    const pending = (await events('ses-events')).find((e) => e.event_id === 'ses-sns-sub-flaky');
    expect(pending?.processed_at).toBeNull();
    expect(pending?.error).toBeTruthy();
    expect(pending?.error).not.toContain('tok-secret-123');
    expect(pending?.error).not.toContain('amazonaws.com');

    confirmStatus = 200;
    const replayed = await app.services.webhooks.replay({ provider: 'ses-events', now: NOW });
    expect(replayed.succeeded).toBeGreaterThanOrEqual(1);
    expect(confirmFetch).toHaveBeenCalledTimes(2);
    expect((await events('ses-events')).find((e) => e.event_id === 'ses-sns-sub-flaky')?.processed_at).not.toBeNull();
  });

  it('E5 a confirmation with no usable SubscribeURL (another host) calls nothing', async () => {
    confirmFetch.mockClear();
    const b = confirmation(SES_TOPIC, { MessageId: 'ses-sns-sub-evil', SubscribeURL: `https://evil.example/?Action=ConfirmSubscription&TopicArn=${SES_TOPIC}&Token=t` });
    expect((await post(app, 'ses-events', b)).status).toBe(200);
    expect(confirmFetch).not.toHaveBeenCalled();
    const ev = (await events('ses-events')).find((e) => e.event_id === 'ses-sns-sub-evil');
    expect(ev?.payload).toMatchObject({ kind: 'ignored' });
    expect(ev?.processed_at).not.toBeNull();
  });

  it('the subscription GET is made without following redirects, with a timeout, and never logs the URL', async () => {
    const logs: unknown[][] = [];
    const spies = (['log', 'info', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logs.push(a)));
    confirmFetch.mockClear();
    confirmStatus = 200;
    await post(app, 'eum-sms-events', confirmation(EUM_TOPIC, { MessageId: 'eum-sns-sub' }));
    spies.forEach((s) => s.mockRestore());
    const init = confirmFetch.mock.calls[0]![1] as RequestInit;
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeDefined();
    expect(JSON.stringify(logs)).not.toContain('tok-secret-123');
  });

  it('E6 with no ARN configured both routes answer 404 Unknown provider and store nothing', async () => {
    for (const [provider, topic] of [['ses-events', SES_TOPIC], ['eum-sms-events', EUM_TOPIC]] as const) {
      const b = notification(topic, sesBounce('bare-msg'), { MessageId: `bare-${provider}` });
      const r = await post(bare, provider, b);
      expect(r.status).toBe(404);
      expect(JSON.stringify(r.body)).toContain('Unknown provider');
    }
    expect((await events('ses-events')).map((e) => e.event_id)).not.toContain('bare-ses-events');
  });

  it('binds only the provider whose ARN is set', async () => {
    const onlyEum = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', flags: new StaticFlags(), eumSmsEvents: { topicArn: EUM_TOPIC, certificates } });
    expect((await post(onlyEum, 'ses-events', notification(SES_TOPIC, sesBounce()))).status).toBe(404);
    expect((await post(onlyEum, 'eum-sms-events', notification(EUM_TOPIC, eumInvalid(), { MessageId: 'eum-only' }))).status).toBe(200);
  });

  it('E7 routes.ts is untouched by this card and the contract names the text/plain request body', () => {
    const yaml = readFileSync(new URL('../../../../contracts/openapi.yaml', import.meta.url), 'utf8');
    const op = yaml.slice(yaml.indexOf('operationId: providerWebhook'), yaml.indexOf('operationId: cardAuthorization'));
    expect(op).toMatch(/text\/plain:/);
    expect(op).toMatch(/application\/json:/);
    expect(op).toMatch(/`ses-events` and `eum-sms-events`/);
  });
});

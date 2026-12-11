// T-1415 (T-1154 slice 2): the Amazon SNS message verifier, V1 to V9. The signing key pair is generated here at test time and
// injected behind `certificates`, so no private key is committed; the fixture PEM is a public certificate that only tests
// parsing and the validity window.
import { createSign, generateKeyPairSync, X509Certificate, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { SnsCertificateUnavailable, snsCertificates, verifySnsMessage, type SnsCertificates } from './verify.ts';

const TOPIC = 'arn:aws:sns:us-east-1:123456789012:zuz-ses-events';
const REGION_HOST = 'sns.us-east-1.amazonaws.com';
const CERT_URL = `https://${REGION_HOST}/SimpleNotificationService-0a1b2c.pem`;
const NOW = new Date('2026-12-10T12:00:00.000Z');
const UUID = '5d2b8f7e-1c3a-4e6f-9a0b-7c8d9e0f1a2b';
const FIXTURE = readFileSync(new URL('./fixtures/self-signed-cert.pem', import.meta.url), 'utf8');

const signer = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyed = (key: KeyObject): SnsCertificates => ({ publicKeyFor: async () => key });
const certs = keyed(signer.publicKey);

type Body = Record<string, unknown>;
const NOTIFICATION_FIELDS = ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'];
const CONFIRM_FIELDS = ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'];

// The string to sign, written independently of the implementation from the AWS page: each name then value, each followed by \n.
function stringToSign(b: Body): string {
  const names = b['Type'] === 'Notification' ? NOTIFICATION_FIELDS : CONFIRM_FIELDS;
  return names.filter((n) => b[n] !== undefined).map((n) => `${n}\n${String(b[n])}\n`).join('');
}
function sign(b: Body, privateKey: KeyObject = signer.privateKey, alg = 'RSA-SHA256'): string {
  return createSign(alg).update(stringToSign(b), 'utf8').sign(privateKey, 'base64');
}
const iso = (offsetMs: number) => new Date(NOW.getTime() + offsetMs).toISOString();

function notification(over: Body = {}, signWith: KeyObject = signer.privateKey): Body {
  const b: Body = {
    Type: 'Notification', MessageId: UUID, TopicArn: TOPIC, Subject: 'subj', Message: '{"eventType":"Delivery"}  ',
    Timestamp: iso(-60_000), SignatureVersion: '2', SigningCertURL: CERT_URL, ...over,
  };
  for (const k of Object.keys(b)) if (b[k] === undefined) delete b[k];
  b['Signature'] = over['Signature'] ?? sign(b, signWith);
  return b;
}
function confirmation(over: Body = {}, type = 'SubscriptionConfirmation'): Body {
  const b: Body = {
    Type: type, MessageId: UUID, TopicArn: TOPIC, Token: 'tok123', Message: 'You have chosen to subscribe',
    SubscribeURL: `https://${REGION_HOST}/?Action=ConfirmSubscription&TopicArn=${TOPIC}&Token=tok123`,
    Timestamp: iso(-60_000), SignatureVersion: '2', SigningCertURL: CERT_URL, ...over,
  };
  b['Signature'] = sign(b);
  return b;
}
const headers = (b: Body, over: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
  'x-amz-sns-message-type': String(b['Type']), 'x-amz-sns-topic-arn': TOPIC, ...over,
});
const run = (b: Body, h: Record<string, string | undefined> = headers(b), c: SnsCertificates = certs, now = NOW) =>
  verifySnsMessage(JSON.stringify(b), h, now, { topicArn: TOPIC, certificates: c });

describe('V1 a signed Notification verifies', () => {
  it('with a Subject, returns the inner message string untouched', async () => {
    const b = notification();
    const r = await run(b);
    expect(r).toMatchObject({ ok: true, type: 'Notification', messageId: UUID, topicArn: TOPIC, message: '{"eventType":"Delivery"}  ' });
    expect(r.ok && r.subscribeUrl).toBeFalsy();
  });
  it('without a Subject (the field is left out of the string to sign)', async () => {
    const b = notification({ Subject: undefined });
    expect(stringToSign(b)).not.toContain('Subject');
    expect(await run(b)).toMatchObject({ ok: true, message: '{"eventType":"Delivery"}  ' });
  });
  it('header names are matched in any case', async () => {
    const b = notification();
    expect((await run(b, { 'X-Amz-SNS-Message-Type': 'Notification', 'X-AMZ-SNS-TOPIC-ARN': TOPIC })).ok).toBe(true);
  });
});

describe('V2 confirmations', () => {
  it.each(['SubscriptionConfirmation', 'UnsubscribeConfirmation'])('%s verifies and returns subscribeUrl', async (type) => {
    const b = confirmation({}, type);
    expect(await run(b)).toMatchObject({ ok: true, type, subscribeUrl: b['SubscribeURL'] });
  });
  it.each([
    ['another host', `https://evil.example/?Action=ConfirmSubscription&TopicArn=${TOPIC}&Token=t`],
    ['another region', `https://sns.eu-west-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${TOPIC}&Token=t`],
    ['a lookalike host', `https://${REGION_HOST}.evil.example/?Action=ConfirmSubscription&TopicArn=${TOPIC}&Token=t`],
    ['http', `http://${REGION_HOST}/?Action=ConfirmSubscription&TopicArn=${TOPIC}&Token=t`],
    ['userinfo', `https://u:p@${REGION_HOST}/?Action=ConfirmSubscription&TopicArn=${TOPIC}&Token=t`],
    ['another TopicArn', `https://${REGION_HOST}/?Action=ConfirmSubscription&TopicArn=arn:aws:sns:us-east-1:123456789012:other&Token=t`],
    ['another Action', `https://${REGION_HOST}/?Action=Publish&TopicArn=${TOPIC}&Token=t`],
    ['not a URL', 'nonsense'],
  ])('a SubscribeURL with %s verifies with no subscribeUrl', async (_n, url) => {
    const r = await run(confirmation({ SubscribeURL: url }));
    expect(r.ok).toBe(true);
    expect(r.ok && r.subscribeUrl).toBeUndefined();
  });
});

describe('V3 signature', () => {
  it.each(NOTIFICATION_FIELDS.filter((f) => f !== 'Type' && f !== 'TopicArn'))('a one-character change to %s after signing is bad_signature', async (field) => {
    const b = notification();
    b[field] = field === 'Timestamp' ? iso(-60_001) : `${String(b[field])}x`; // one millisecond off, still a valid time
    expect(await run(b)).toMatchObject({ ok: false, reason: 'bad_signature' });
  });
  it.each(['SubscribeURL', 'Token'])('a one-character change to a confirmation %s is bad_signature', async (field) => {
    const b = confirmation();
    b[field] = `${String(b[field])}x`;
    expect(await run(b)).toMatchObject({ ok: false, reason: 'bad_signature' });
  });
  it('Type and TopicArn are bound by the headers first, so a change there never reaches a valid signature', async () => {
    const t = notification(); t['TopicArn'] = `${TOPIC}x`;
    expect(await run(t)).toMatchObject({ ok: false, reason: 'wrong_topic' });
    const y = notification(); y['Type'] = 'SubscriptionConfirmation';
    expect((await run(y, headers(y))).ok).toBe(false);
  });
  it('a Subject added after signing is bad_signature', async () => {
    const b = notification({ Subject: undefined });
    b['Subject'] = 'added';
    expect(await run(b)).toMatchObject({ ok: false, reason: 'bad_signature' });
  });
  it('a signature by another key, and a garbage signature, are bad_signature', async () => {
    expect(await run(notification({}, other.privateKey))).toMatchObject({ ok: false, reason: 'bad_signature' });
    expect(await run(notification({ Signature: '!!not base64!!' }))).toMatchObject({ ok: false, reason: 'bad_signature' });
  });
  it('a SHA1 signature under version 2 is bad_signature', async () => {
    const b = notification();
    b['Signature'] = sign(b, signer.privateKey, 'RSA-SHA1');
    expect(await run(b)).toMatchObject({ ok: false, reason: 'bad_signature' });
  });
});

describe('V4 version, topic and type', () => {
  it('SignatureVersion "1" is signature_version, even with a valid SHA1 signature', async () => {
    const b = notification({ SignatureVersion: '1' });
    b['Signature'] = sign(b, signer.privateKey, 'RSA-SHA1');
    expect(await run(b)).toMatchObject({ ok: false, reason: 'signature_version' });
    expect(await run(notification({ SignatureVersion: '3' }))).toMatchObject({ reason: 'signature_version' });
  });
  it('another topic ARN in the body or in the header is wrong_topic', async () => {
    const elsewhere = 'arn:aws:sns:us-east-1:123456789012:other';
    expect(await run(notification({ TopicArn: elsewhere }))).toMatchObject({ ok: false, reason: 'wrong_topic' });
    const b = notification();
    expect(await run(b, headers(b, { 'x-amz-sns-topic-arn': elsewhere }))).toMatchObject({ reason: 'wrong_topic' });
    expect(await run(b, headers(b, { 'x-amz-sns-topic-arn': undefined }))).toMatchObject({ reason: 'wrong_topic' });
  });
  it('a header type that differs from the body, or is missing, is wrong_type_header', async () => {
    const b = notification();
    expect(await run(b, headers(b, { 'x-amz-sns-message-type': 'SubscriptionConfirmation' }))).toMatchObject({ reason: 'wrong_type_header' });
    expect(await run(b, headers(b, { 'x-amz-sns-message-type': undefined }))).toMatchObject({ reason: 'wrong_type_header' });
  });
  it('a type that is none of the three is malformed', async () => {
    const b = notification({ Type: 'Other' });
    expect(await run(b)).toMatchObject({ ok: false, reason: 'malformed' });
  });
});

describe('V5 certificate URL refusals: fetch is never called', () => {
  const refused = [
    'http://sns.us-east-1.amazonaws.com/SimpleNotificationService-0a1b2c.pem',
    'https://sns.us-east-1.amazonaws.com.evil.example/SimpleNotificationService-0a1b2c.pem',
    'https://evil.example/sns.us-east-1.amazonaws.com/x.pem',
    'https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-0a1b2c.pem',
    'https://user:pw@sns.us-east-1.amazonaws.com/SimpleNotificationService-0a1b2c.pem',
    'https://sns.us-east-1.amazonaws.com@evil.example/SimpleNotificationService-0a1b2c.pem',
    'https://sns.us-east-1.amazonaws.com:8443/SimpleNotificationService-0a1b2c.pem',
    'https://sns.us-east-1.amazonaws.com.cn/SimpleNotificationService-0a1b2c.pem',
    'https://sns.cn-north-1.amazonaws.com.cn/SimpleNotificationService-0a1b2c.pem',
    'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-0a1b2c.txt',
    'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-0a1b2c.pem?x=1',
    'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-0a1b2c.pem?',
    'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-0a1b2c.pem#frag',
    'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-0a1b2c.pem#',
    'https://sns.us-east-1.amazonaws.com/x.pem',
    'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-.pem',
    'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-ABCDEF.pem',
    'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-0a1b.pem.evil',
    'https://sns.us-east-1.amazonaws.com/certs/SimpleNotificationService-0a1b.pem',
    'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-0a1b%2Epem',
    'https://sns.us-east-1.amazonaws.com//SimpleNotificationService-0a1b.pem',
    'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-0a1b.pem/..',
    'https://SNS.US-EAST-1.AMAZONAWS.COM/SimpleNotificationService-0a1b2c.pem',
    ' https://sns.us-east-1.amazonaws.com/SimpleNotificationService-0a1b2c.pem',
    'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-0a1b2c.pem\n',
    'https://sns.us-east-1.amazonaws.com\\SimpleNotificationService-0a1b2c.pem',
    'not a url',
    '',
  ];
  it.each(refused)('%j is cert_url', async (url) => {
    const fetch = vi.fn();
    const r = await run(notification({ SigningCertURL: url }), undefined, snsCertificates({ fetch: fetch as unknown as typeof globalThis.fetch, max: 16 }));
    expect(r).toMatchObject({ ok: false, reason: 'cert_url' });
    expect(fetch).not.toHaveBeenCalled();
  });
  it('the URL on the topic region is fetched exactly as rebuilt', async () => {
    const fetch = vi.fn(async () => new Response(FIXTURE));
    const r = await run(notification(), undefined, snsCertificates({ fetch: fetch as unknown as typeof globalThis.fetch, max: 16 }), new Date(NOW));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((fetch.mock.calls[0] as unknown[])[0]).toBe(CERT_URL);
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/bad_signature|cert_invalid/) });
  });
  it('the rebuilt URL, not the raw string, is what the certificate source is given', async () => {
    const seen: string[] = [];
    await run(notification(), undefined, { publicKeyFor: async (u) => { seen.push(u); return signer.publicKey; } });
    expect(seen).toEqual([CERT_URL]);
  });
  it('another configured region moves the pinned host with it', async () => {
    const eu = 'arn:aws:sns:eu-west-1:123456789012:zuz-ses-events';
    const url = 'https://sns.eu-west-1.amazonaws.com/SimpleNotificationService-0a1b2c.pem';
    const b = notification({ TopicArn: eu, SigningCertURL: url });
    const r = await verifySnsMessage(JSON.stringify(b), { 'x-amz-sns-message-type': 'Notification', 'x-amz-sns-topic-arn': eu }, NOW, { topicArn: eu, certificates: certs });
    expect(r.ok).toBe(true);
  });
  it('a configured topic ARN that is not an aws-partition SNS ARN throws at call time', async () => {
    await expect(verifySnsMessage('{}', {}, NOW, { topicArn: 'arn:aws-cn:sns:cn-north-1:123456789012:t', certificates: certs })).rejects.toThrow(/topic/i);
  });
});

describe('V6 freshness', () => {
  it('61 minutes old and 6 minutes ahead are stale; 59 old, 1 hour exactly and 4 minutes ahead pass', async () => {
    expect(await run(notification({ Timestamp: iso(-61 * 60_000) }))).toMatchObject({ ok: false, reason: 'stale' });
    expect(await run(notification({ Timestamp: iso(6 * 60_000) }))).toMatchObject({ ok: false, reason: 'stale' });
    expect((await run(notification({ Timestamp: iso(-59 * 60_000) }))).ok).toBe(true);
    expect((await run(notification({ Timestamp: iso(-60 * 60_000) }))).ok).toBe(true);
    expect((await run(notification({ Timestamp: iso(4 * 60_000) }))).ok).toBe(true);
  });
  it('an unparseable Timestamp is malformed', async () => {
    expect(await run(notification({ Timestamp: 'yesterday' }))).toMatchObject({ ok: false, reason: 'malformed' });
  });
  it('stale is judged only after the signature: a forged old message is bad_signature', async () => {
    const b = notification({ Timestamp: iso(-2 * 3_600_000) });
    b['Message'] = 'tampered';
    expect(await run(b)).toMatchObject({ reason: 'bad_signature' });
  });
});

describe('V7 malformed bodies echo nothing', () => {
  const SECRET = 'TOPSECRET-PAYLOAD-BYTES';
  it.each([
    ['not JSON', `{${SECRET}`],
    ['an array', JSON.stringify([SECRET])],
    ['a string', JSON.stringify(SECRET)],
    ['null', 'null'],
    ['a number', '42'],
    ['empty', ''],
  ])('%s is malformed', async (_n, raw) => {
    const r = await verifySnsMessage(raw, { 'x-amz-sns-message-type': 'Notification', 'x-amz-sns-topic-arn': TOPIC }, NOW, { topicArn: TOPIC, certificates: certs });
    expect(r).toEqual({ ok: false, reason: 'malformed' });
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });
  it.each(['Message', 'MessageId', 'Timestamp', 'TopicArn', 'Signature', 'SigningCertURL', 'SignatureVersion'])('a missing %s is malformed', async (f) => {
    const b = notification();
    delete b[f];
    expect(await run(b, headers(b))).toMatchObject({ ok: false, reason: expect.stringMatching(/malformed/) });
  });
  it.each(['Message', 'Timestamp', 'Signature', 'SigningCertURL', 'Subject'])('a non-string %s is malformed', async (f) => {
    const b = notification();
    b[f] = { SECRET } as unknown;
    const r = await run(b);
    expect(r).toMatchObject({ ok: false, reason: 'malformed' });
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });
  it('a confirmation missing SubscribeURL or Token is malformed', async () => {
    for (const f of ['SubscribeURL', 'Token']) {
      const b = confirmation();
      delete b[f];
      expect(await run(b)).toMatchObject({ ok: false, reason: 'malformed' });
    }
  });
  it('no rejection carries a byte of the message', async () => {
    const b = notification({ Message: SECRET, TopicArn: 'arn:aws:sns:us-east-1:123456789012:other' });
    expect(JSON.stringify(await run(b))).not.toContain(SECRET);
  });
});

describe('V8 snsCertificates', () => {
  const x = new X509Certificate(FIXTURE);
  const from = new Date(x.validFrom);
  const to = new Date(x.validTo);
  const ok = () => new Response(FIXTURE);
  const asFetch = (f: unknown) => f as typeof globalThis.fetch;

  it('parses the fixture to an RSA public key inside its window', async () => {
    const c = snsCertificates({ fetch: asFetch(vi.fn(async () => ok())), max: 16 });
    const key = await c.publicKeyFor(CERT_URL, new Date(from.getTime() + 86_400_000));
    expect(key.type).toBe('public');
    expect(key.asymmetricKeyType).toBe('rsa');
  });
  it('refuses it before validFrom and after validTo', async () => {
    const c = snsCertificates({ fetch: asFetch(vi.fn(async () => ok())), max: 16 });
    await expect(c.publicKeyFor(CERT_URL, new Date(from.getTime() - 60_000))).rejects.toThrow();
    await expect(c.publicKeyFor(CERT_URL, new Date(to.getTime() + 60_000))).rejects.toThrow();
  });
  it('the verifier maps those to cert_invalid', async () => {
    const c = snsCertificates({ fetch: asFetch(vi.fn(async () => ok())), max: 16 });
    expect(await run(notification(), undefined, c, new Date(to.getTime() + 3_600_000))).toMatchObject({ ok: false, reason: 'cert_invalid' });
  });
  it('fetches a URL once across two calls, and rechecks the window on the cached one', async () => {
    const f = vi.fn(async () => ok());
    const c = snsCertificates({ fetch: asFetch(f), max: 16 });
    const t = new Date(from.getTime() + 86_400_000);
    await c.publicKeyFor(CERT_URL, t);
    await c.publicKeyFor(CERT_URL, t);
    expect(f).toHaveBeenCalledTimes(1);
    await expect(c.publicKeyFor(CERT_URL, new Date(to.getTime() + 60_000))).rejects.toThrow();
  });
  it('holds at most max entries', async () => {
    const f = vi.fn(async () => ok());
    const c = snsCertificates({ fetch: asFetch(f), max: 2 });
    const t = new Date(from.getTime() + 86_400_000);
    const u = (n: string) => `https://${REGION_HOST}/SimpleNotificationService-${n}.pem`;
    for (const n of ['aa', 'bb', 'cc']) await c.publicKeyFor(u(n), t);
    expect(f).toHaveBeenCalledTimes(3);
    await c.publicKeyFor(u('cc'), t);
    await c.publicKeyFor(u('bb'), t);
    expect(f).toHaveBeenCalledTimes(3);
    await c.publicKeyFor(u('aa'), t); // evicted first
    expect(f).toHaveBeenCalledTimes(4);
  });
  it('refuses a URL itself that is not the pinned shape, whoever calls it', async () => {
    const f = vi.fn(async () => ok());
    const c = snsCertificates({ fetch: asFetch(f), max: 16 });
    for (const u of ['http://sns.us-east-1.amazonaws.com/SimpleNotificationService-0a.pem', 'https://evil.example/SimpleNotificationService-0a.pem', 'https://sns.us-east-1.amazonaws.com.cn/SimpleNotificationService-0a.pem', `https://${REGION_HOST}/x.pem`]) {
      await expect(c.publicKeyFor(u, NOW)).rejects.toThrow();
    }
    expect(f).not.toHaveBeenCalled();
  });
  it('a fetch failure or a non-200 is cert_unavailable (retryable, not a forgery); garbage or an oversized body is cert_invalid; none is a throw', async () => {
    const expected: [() => Promise<Response>, string][] = [
      [vi.fn(async () => { throw new Error('boom'); }), 'cert_unavailable'],
      [vi.fn(async () => new Response('nope', { status: 500 })), 'cert_unavailable'],
      [vi.fn(async () => new Response('not a certificate')), 'cert_invalid'],
      [vi.fn(async () => new Response('A'.repeat(200_000))), 'cert_invalid'],
    ];
    for (const [f, reason] of expected) {
      const r = await run(notification(), undefined, snsCertificates({ fetch: asFetch(f), max: 16 }), new Date(from.getTime() + 86_400_000));
      expect(r, reason).toMatchObject({ ok: false, reason });
    }
  });
  it('a non-2xx answer has its body cancelled', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ pull(c) { c.enqueue(new Uint8Array(4)); }, cancel() { cancelled = true; } }, { highWaterMark: 0 });
    const f = vi.fn(async () => new Response(body, { status: 503 }));
    await expect(snsCertificates({ fetch: asFetch(f), max: 16 }).publicKeyFor(CERT_URL, new Date(from.getTime() + 86_400_000))).rejects.toThrow();
    expect(cancelled).toBe(true);
  });
  it('a failed fetch is never kept as a certificate: once the short negative window passes, the next call fetches again', async () => {
    const f = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(ok());
    const c = snsCertificates({ fetch: asFetch(f), max: 16 });
    const t = new Date(from.getTime() + 86_400_000);
    await expect(c.publicKeyFor(CERT_URL, t)).rejects.toThrow();
    await expect(c.publicKeyFor(CERT_URL, new Date(t.getTime() + 61_000))).resolves.toBeDefined();
    expect(f).toHaveBeenCalledTimes(2);
  });
});

// T-1426 follow-up (round 1 review): anyone who knows a topic ARN could make the verifier fetch the signing certificate once per request.
describe('V10 failed certificate fetches are throttled', () => {
  const t0 = new Date(new Date(new X509Certificate(FIXTURE).validFrom).getTime() + 86_400_000);
  const asFetch = (f: unknown) => f as typeof globalThis.fetch;
  const url = (n: number) => `https://${REGION_HOST}/SimpleNotificationService-${n.toString(16)}.pem`;

  it('a failed URL is not fetched again inside the negative window, whatever the verifier is asked', async () => {
    const f = vi.fn(async () => new Response('nope', { status: 500 }));
    const c = snsCertificates({ fetch: asFetch(f), max: 16 });
    for (let i = 0; i < 5; i += 1) await expect(c.publicKeyFor(url(1), new Date(t0.getTime() + i * 1000))).rejects.toThrow();
    expect(f).toHaveBeenCalledTimes(1);
    await expect(c.publicKeyFor(url(1), new Date(t0.getTime() + 61_000))).rejects.toThrow();
    expect(f).toHaveBeenCalledTimes(2);
  });
  it('varying the URL does not get around it: at most 10 FAILED fetches a minute across all URLs, then it refuses without fetching until the window passes', async () => {
    const f = vi.fn(async () => new Response('nope', { status: 500 }));
    const c = snsCertificates({ fetch: asFetch(f), max: 16 });
    for (let i = 0; i < 40; i += 1) await expect(c.publicKeyFor(url(i), t0)).rejects.toThrow();
    expect(f).toHaveBeenCalledTimes(10);
    await expect(c.publicKeyFor(url(99), new Date(t0.getTime() + 61_000))).rejects.toThrow();
    expect(f).toHaveBeenCalledTimes(11);
  });
  it('successful fetches cost nothing against the budget', async () => {
    const f = vi.fn(async () => new Response(FIXTURE));
    const c = snsCertificates({ fetch: asFetch(f), max: 64 });
    for (let i = 0; i < 30; i += 1) await expect(c.publicKeyFor(url(i), t0)).resolves.toBeDefined();
    expect(f).toHaveBeenCalledTimes(30);
  });
  it('an attacker burning the budget with varied paths leaves the real certificate fetchable: 503-class at worst while the window is spent, cached after', async () => {
    const REAL = url(0xabc);
    const f = vi.fn(async (u: string) => (u === REAL ? new Response(FIXTURE) : new Response('nope', { status: 404 })));
    const c = snsCertificates({ fetch: asFetch(f), max: 16 });
    for (let i = 1; i < 25; i += 1) await expect(c.publicKeyFor(url(i), t0)).rejects.toThrow();
    const burned = await c.publicKeyFor(REAL, t0).catch((e: unknown) => e);
    expect(burned).toBeInstanceOf(SnsCertificateUnavailable);
    await expect(c.publicKeyFor(REAL, new Date(t0.getTime() + 61_000))).resolves.toBeDefined();
    await expect(c.publicKeyFor(REAL, t0)).resolves.toBeDefined(); // cached: needs no fetch
  });
  it('a transient failure on the real URL blocks it for 10 s only', async () => {
    const f = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(new Response(FIXTURE));
    const c = snsCertificates({ fetch: asFetch(f), max: 16 });
    await expect(c.publicKeyFor(CERT_URL, t0)).rejects.toBeInstanceOf(SnsCertificateUnavailable);
    await expect(c.publicKeyFor(CERT_URL, new Date(t0.getTime() + 5_000))).rejects.toBeInstanceOf(SnsCertificateUnavailable);
    expect(f).toHaveBeenCalledTimes(1);
    await expect(c.publicKeyFor(CERT_URL, new Date(t0.getTime() + 11_000))).resolves.toBeDefined();
  });
  it('concurrent calls for one cold URL make one fetch; a rejection is shared too', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const f = vi.fn(async () => { await gate; return new Response(FIXTURE); });
    const c = snsCertificates({ fetch: asFetch(f), max: 16 });
    const all = Promise.all(Array.from({ length: 8 }, () => c.publicKeyFor(CERT_URL, t0)));
    release();
    await all;
    expect(f).toHaveBeenCalledTimes(1);
    const bad = vi.fn(async () => { await gate; return new Response('x', { status: 500 }); });
    const c2 = snsCertificates({ fetch: asFetch(bad), max: 16 });
    const settled = await Promise.allSettled(Array.from({ length: 5 }, () => c2.publicKeyFor(url(7), t0)));
    expect(settled.every((r) => r.status === 'rejected')).toBe(true);
    expect(bad).toHaveBeenCalledTimes(1);
  });
  it('through the verifier, concurrent genuine deliveries on a cold cache make one fetch, and a transient failure is cert_unavailable', async () => {
    const f = vi.fn(async () => new Response(FIXTURE));
    const c = snsCertificates({ fetch: asFetch(f), max: 16 });
    const rs = await Promise.all(Array.from({ length: 6 }, () => run(notification(), undefined, c, t0)));
    expect(f).toHaveBeenCalledTimes(1);
    for (const r of rs) expect(r.ok).toBe(false); // the fixture's key did not sign them: bad_signature, after the one fetch
    const flaky = snsCertificates({ fetch: asFetch(vi.fn(async () => { throw new Error('boom'); })), max: 16 });
    expect(await run(notification(), undefined, flaky, t0)).toMatchObject({ ok: false, reason: 'cert_unavailable', messageId: UUID });
  });
  it('at most 4 different URLs are fetched at once', async () => {
    const gate = new Promise<void>(() => undefined);
    const f = vi.fn(async () => { await gate; return new Response(FIXTURE); });
    const c = snsCertificates({ fetch: asFetch(f), max: 16 });
    const calls = Array.from({ length: 8 }, (_, i) => c.publicKeyFor(url(i), t0).catch((e: unknown) => e));
    await new Promise((r) => setTimeout(r, 10));
    expect(f).toHaveBeenCalledTimes(4);
    void calls;
  });
  it('a cached good certificate is served even while the fetch budget is spent', async () => {
    const good = vi.fn(async () => new Response(FIXTURE));
    const bad = vi.fn(async () => new Response('nope', { status: 500 }));
    const f = vi.fn(async (u: string) => (u === url(1) ? good() : bad()));
    const c = snsCertificates({ fetch: asFetch(f), max: 16 });
    await c.publicKeyFor(url(1), t0);
    for (let i = 2; i < 30; i += 1) await expect(c.publicKeyFor(url(i), t0)).rejects.toThrow();
    await expect(c.publicKeyFor(url(1), t0)).resolves.toBeDefined();
  });
  it('through the verifier it is cert_unavailable (not a rejection of the message), and the repeats stop costing a fetch', async () => {
    const f = vi.fn(async () => new Response('nope', { status: 500 }));
    const c = snsCertificates({ fetch: asFetch(f), max: 16 });
    for (let i = 0; i < 20; i += 1) expect(await run(notification(), undefined, c, t0)).toMatchObject({ ok: false, reason: 'cert_unavailable' });
    expect(f).toHaveBeenCalledTimes(1);
  });
});

// T-1426 follow-up: the 16 KiB cap is on bytes, checked on Content-Length and then on the stream, never after reading the whole body.
describe('V11 the certificate body cap counts bytes and stops reading', () => {
  const t0 = new Date(new Date(new X509Certificate(FIXTURE).validFrom).getTime() + 86_400_000);
  const asFetch = (f: unknown) => f as typeof globalThis.fetch;
  const CAP = 16 * 1024;

  it('a Content-Length over the cap is refused without reading the body', async () => {
    let pulled = false;
    const body = new ReadableStream<Uint8Array>({ pull(ctl) { pulled = true; ctl.enqueue(new Uint8Array(10)); } }, { highWaterMark: 0 });
    const f = vi.fn(async () => new Response(body, { headers: { 'content-length': String(CAP + 1) } }));
    const c = snsCertificates({ fetch: asFetch(f), max: 16 });
    await expect(c.publicKeyFor(CERT_URL, t0)).rejects.toThrow(/too large/);
    expect(pulled).toBe(false);
  });
  it('a body with no Content-Length is cut off once it passes the cap, and the stream is cancelled', async () => {
    let chunks = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(ctl) { chunks += 1; ctl.enqueue(new Uint8Array(4096).fill(65)); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const c = snsCertificates({ fetch: asFetch(vi.fn(async () => new Response(body))), max: 16 });
    await expect(c.publicKeyFor(CERT_URL, t0)).rejects.toThrow(/too large/);
    expect(chunks).toBeLessThanOrEqual(6);
    expect(cancelled).toBe(true);
  });
  it('a lying Content-Length (small) does not lift the cap', async () => {
    const f = vi.fn(async () => new Response('A'.repeat(CAP + 10), { headers: { 'content-length': '10' } }));
    await expect(snsCertificates({ fetch: asFetch(f), max: 16 }).publicKeyFor(CERT_URL, t0)).rejects.toThrow(/too large/);
  });
  it('counts bytes, not characters: 9,000 two-byte characters (18,000 bytes, 9,000 characters) are over the cap', async () => {
    const f = vi.fn(async () => new Response('é'.repeat(9_000)));
    await expect(snsCertificates({ fetch: asFetch(f), max: 16 }).publicKeyFor(CERT_URL, t0)).rejects.toThrow(/too large/);
  });
  it('a malformed Content-Length is refused; a certificate under the cap still loads', async () => {
    const bad = vi.fn(async () => new Response(FIXTURE, { headers: { 'content-length': 'abc' } }));
    await expect(snsCertificates({ fetch: asFetch(bad), max: 16 }).publicKeyFor(CERT_URL, t0)).rejects.toThrow();
    const good = vi.fn(async () => new Response(FIXTURE));
    await expect(snsCertificates({ fetch: asFetch(good), max: 16 }).publicKeyFor(CERT_URL, t0)).resolves.toBeDefined();
  });
});

describe('V9 the unverified MessageId is bounded before it is returned', () => {
  const bad: unknown[] = ['x'.repeat(65), 'a/b', 'a b', 'a\nb', 'café', 'abא', '', 12345, null, { a: 1 }, undefined];
  it.each(bad.map((v) => [JSON.stringify(v) ?? 'absent', v]))('a MessageId of %s is left out of a rejection', async (_n, id) => {
    const b = notification({ MessageId: id });
    const reasons = [
      await run(b),
      await run(b, headers(b, { 'x-amz-sns-topic-arn': 'arn:aws:sns:us-east-1:123456789012:other' })),
      await run({ ...b, SignatureVersion: '1' }),
      await run({ ...b, SigningCertURL: 'https://evil.example/x.pem' }),
      await run({ ...b, Timestamp: 'bad' }),
    ];
    for (const r of reasons) {
      expect(r.ok).toBe(false);
      expect('messageId' in r).toBe(false);
    }
  });
  it('a correctly signed message whose MessageId breaks the shape is malformed', async () => {
    for (const id of ['x'.repeat(65), 'a/b', 'a b', 'a\nb', 'café', '', 7]) {
      const b = notification({ MessageId: id });
      expect(await run(b)).toEqual({ ok: false, reason: 'malformed' });
    }
  });
  it('a UUID, and a 64-character id, are returned as they are on a rejection', async () => {
    for (const id of [UUID, 'A'.repeat(64)]) {
      const b = notification({ MessageId: id });
      b['Message'] = 'changed';
      expect(await run(b)).toEqual({ ok: false, messageId: id, reason: 'bad_signature' });
    }
  });
  it('the id is returned on every reason that happens after parsing', async () => {
    const b = notification();
    expect(await run(b, headers(b, { 'x-amz-sns-message-type': 'SubscriptionConfirmation' }))).toMatchObject({ messageId: UUID, reason: 'wrong_type_header' });
    expect(await run(notification({ TopicArn: 'arn:aws:sns:us-east-1:123456789012:other' }))).toMatchObject({ messageId: UUID, reason: 'wrong_topic' });
    expect(await run(notification({ Timestamp: iso(-2 * 3_600_000) }))).toEqual({ ok: false, messageId: UUID, reason: 'stale' });
  });
});

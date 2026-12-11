// Amazon SNS message verifier (T-1415; T-1154 decisions D4 and D5). SNS delivers SES and End User Messaging events over HTTPS;
// the SNS signature and the pinned topic ARN are the authentication (no shared secret in the URL). Nothing in the body is
// trusted, or reaches the network, until it has the exact shape AWS signs with.
//
// String to sign: AWS, "Verifying the signatures of Amazon SNS messages"
// (https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message-verify-message-signature.html).
// Notification: Message, MessageId, Subject (only if present), Timestamp, TopicArn, Type.
// SubscriptionConfirmation and UnsubscribeConfirmation: Message, MessageId, SubscribeURL, Timestamp, Token, TopicArn, Type.
// Each field name, a newline, its value, a newline; one trailing newline and no other. SignatureVersion 1 is SHA1 (refused
// here), 2 is SHA256 with the signing certificate's RSA key.
import { createVerify, X509Certificate, type KeyObject } from 'node:crypto';

export type SnsType = 'Notification' | 'SubscriptionConfirmation' | 'UnsubscribeConfirmation';
export type SnsRejectReason =
  | 'malformed' | 'wrong_type_header' | 'wrong_topic' | 'signature_version' | 'cert_url' | 'cert_invalid' | 'cert_unavailable' | 'bad_signature' | 'stale';
// `cert_unavailable` (T-1426 review): the signing certificate could not be fetched just now (network, non-2xx, throttled, recently failed). The message is NOT shown
// to be forged, so a caller must answer a retryable 5xx, not a rejection: SNS retries only 5xx and 429.

export type SnsVerified =
  | { ok: true; type: SnsType; messageId: string; topicArn: string; timestamp: string; message: string; subscribeUrl?: string }
  | { ok: false; messageId?: string; reason: SnsRejectReason };

/** Thrown by a certificate source when the certificate could not be obtained for a reason that says nothing about the message (the verifier maps it to `cert_unavailable`). */
export class SnsCertificateUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnsCertificateUnavailable';
  }
}

export interface SnsCertificates {
  /** The signing certificate's public key for a URL already checked (and rebuilt) by the verifier. Throws when it cannot. */
  publicKeyFor(certUrl: string, now: Date): Promise<KeyObject>;
}

export interface VerifySnsOptions {
  /** The one topic this endpoint accepts: `arn:aws:sns:<region>:<account>:<name>`. */
  topicArn: string;
  certificates: SnsCertificates;
}

export const SNS_MAX_AGE_MS = 60 * 60_000;
export const SNS_MAX_AHEAD_MS = 5 * 60_000;

const TOPIC_ARN = /^arn:aws:sns:([a-z]{2}(?:-[a-z]+)+-\d{1,2}):\d{12}:[A-Za-z0-9_-]{1,256}$/;
const CERT_PATH = /^\/SimpleNotificationService-[0-9a-f]+\.pem$/;
const MESSAGE_ID = /^[A-Za-z0-9-]{1,64}$/;
const TYPES: readonly string[] = ['Notification', 'SubscriptionConfirmation', 'UnsubscribeConfirmation'];
const NOTIFICATION_SIGNED = ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'] as const;
const CONFIRMATION_SIGNED = ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'] as const;

const regionOf = (topicArn: string): string => {
  const m = TOPIC_ARN.exec(topicArn);
  if (!m?.[1]) throw new Error('SNS topic ARN must be arn:aws:sns:<region>:<account>:<name> in the aws partition');
  return m[1];
};
const certHost = (region: string) => `sns.${region}.amazonaws.com`;

/** The URL to fetch, rebuilt from the checked host and path; undefined unless `raw` is exactly that. */
function pinnedCertUrl(raw: string, region: string): string | undefined {
  let u: URL;
  try { u = new URL(raw); } catch { return undefined; }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.port !== '' || u.search !== '' || u.hash !== '') return undefined;
  if (u.hostname !== certHost(region) || !CERT_PATH.test(u.pathname)) return undefined;
  const rebuilt = `https://${certHost(region)}${u.pathname}`;
  return rebuilt === raw ? rebuilt : undefined;
}

function header(headers: Record<string, string | undefined>, name: string): string | undefined {
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === name) return v;
  return undefined;
}

const str = (v: unknown): v is string => typeof v === 'string';

/** A SubscribeURL is handed on only for the topic's own region host, the ConfirmSubscription action and the same topic. */
function safeSubscribeUrl(raw: string, region: string, topicArn: string): string | undefined {
  let u: URL;
  try { u = new URL(raw); } catch { return undefined; }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.port !== '' || u.hash !== '') return undefined;
  if (u.hostname !== certHost(region)) return undefined;
  if (u.searchParams.get('Action') !== 'ConfirmSubscription' || u.searchParams.get('TopicArn') !== topicArn) return undefined;
  return raw;
}

export async function verifySnsMessage(
  rawBody: string,
  headers: Record<string, string | undefined>,
  now: Date,
  opts: VerifySnsOptions,
): Promise<SnsVerified> {
  const region = regionOf(opts.topicArn); // a configuration error, not a rejection
  let parsed: unknown;
  try { parsed = JSON.parse(rawBody); } catch { return { ok: false, reason: 'malformed' }; }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { ok: false, reason: 'malformed' };
  const b = parsed as Record<string, unknown>;

  // D5: the id is unverified; it is returned on a rejection only in the shape of an SNS MessageId.
  const boundedId = str(b['MessageId']) && MESSAGE_ID.test(b['MessageId']) ? b['MessageId'] : undefined;
  const reject = (reason: SnsRejectReason): SnsVerified => ({ ok: false, ...(boundedId ? { messageId: boundedId } : {}), reason });

  const type = b['Type'];
  if (!str(type) || !TYPES.includes(type)) return reject('malformed');
  const signed = type === 'Notification' ? NOTIFICATION_SIGNED : CONFIRMATION_SIGNED;
  for (const f of [...signed.filter((n) => n !== 'Subject'), 'Signature', 'SignatureVersion', 'SigningCertURL']) if (!str(b[f])) return reject('malformed');
  if (b['Subject'] !== undefined && !str(b['Subject'])) return reject('malformed');
  if (!boundedId) return reject('malformed');
  const field = (n: string) => b[n] as string;

  if (header(headers, 'x-amz-sns-message-type') !== type) return reject('wrong_type_header');
  if (field('TopicArn') !== opts.topicArn || header(headers, 'x-amz-sns-topic-arn') !== opts.topicArn) return reject('wrong_topic');
  if (field('SignatureVersion') !== '2') return reject('signature_version');
  const certUrl = pinnedCertUrl(field('SigningCertURL'), region);
  if (!certUrl) return reject('cert_url');

  const ts = Date.parse(field('Timestamp'));
  if (Number.isNaN(ts)) return reject('malformed');

  let key: KeyObject;
  try { key = await opts.certificates.publicKeyFor(certUrl, now); } catch (e) { return reject(e instanceof SnsCertificateUnavailable ? 'cert_unavailable' : 'cert_invalid'); }

  const stringToSign = signed.filter((n) => n !== 'Subject' || b['Subject'] !== undefined).map((n) => `${n}\n${field(n)}\n`).join('');
  let good: boolean;
  try { good = createVerify('RSA-SHA256').update(stringToSign, 'utf8').verify(key, field('Signature'), 'base64'); } catch { good = false; }
  if (!good) return reject('bad_signature');

  const age = now.getTime() - ts;
  if (age > SNS_MAX_AGE_MS || -age > SNS_MAX_AHEAD_MS) return reject('stale');

  const subscribeUrl = type === 'Notification' ? undefined : safeSubscribeUrl(field('SubscribeURL'), region, opts.topicArn);
  return {
    ok: true, type: type as SnsType, messageId: boundedId, topicArn: field('TopicArn'), timestamp: field('Timestamp'), message: field('Message'),
    ...(subscribeUrl ? { subscribeUrl } : {}),
  };
}

export interface SnsCertificatesOptions {
  fetch: typeof globalThis.fetch;
  /** Most certificates kept (oldest out first). */
  max: number;
}

const MAX_PEM_BYTES = 16 * 1024;
const FETCH_TIMEOUT_MS = 5_000;
const HOST_RE = /^sns\.[a-z]{2}(?:-[a-z]+)+-\d{1,2}\.amazonaws\.com$/;
/**
 * T-1426 review: a URL whose fetch failed is not fetched again for 10 s (one transient failure on the real URL must not block it for long); at most 10 FAILED fetches a
 * minute across all URLs are allowed, after which an uncached fetch is refused (answered 503 so SNS retries) until the window passes; successful fetches populate the cache and cost
 * nothing; concurrent calls for one URL share one fetch; and at most 4 different URLs are in flight at once.
 */
const NEGATIVE_TTL_MS = 10_000;
const FAILURE_WINDOW_MS = 60_000;
const MAX_FAILURES_PER_WINDOW = 10;
const MAX_INFLIGHT = 4;
const MAX_NEGATIVE_ENTRIES = 256;

/** The response body as text, never more than `max` bytes: Content-Length first, then the stream with a running byte count (a stream past the cap is cancelled). */
async function readCapped(res: Response, max: number): Promise<string> {
  const declared = res.headers.get('content-length');
  if (declared !== null) {
    if (!/^\d{1,12}$/.test(declared.trim())) throw new Error('certificate length unusable');
    if (Number(declared) > max) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error('certificate too large');
    }
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new Error('certificate too large');
    }
    parts.push(value);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts));
}

/** The default certificate source: https and the SNS host of some commercial region only, the pinned path, bounded cache, failed fetches remembered briefly and budgeted, single-flight. */
export function snsCertificates(o: SnsCertificatesOptions): SnsCertificates {
  if (!Number.isInteger(o.max) || o.max < 1) throw new Error('snsCertificates max must be a positive integer');
  const cache = new Map<string, X509Certificate>();
  const failedUntil = new Map<string, number>();
  const inflight = new Map<string, Promise<X509Certificate>>();
  let windowStart = 0;
  let failures = 0;

  async function load(certUrl: string): Promise<X509Certificate> {
    let res: Response;
    try {
      res = await o.fetch(certUrl, { redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    } catch {
      throw new SnsCertificateUnavailable('certificate fetch failed');
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new SnsCertificateUnavailable(`certificate fetch answered ${res.status}`);
    }
    let text: string;
    try {
      text = await readCapped(res, MAX_PEM_BYTES);
    } catch (e) {
      if (e instanceof Error && /too large|length unusable/.test(e.message)) throw e;
      throw new SnsCertificateUnavailable('certificate body could not be read');
    }
    return new X509Certificate(text);
  }

  return {
    async publicKeyFor(certUrl, now) {
      let cert = cache.get(certUrl);
      if (!cert) {
        // Defence in depth: the verifier has already pinned the region; this source refuses anything off the SNS host shape.
        const u = new URL(certUrl);
        if (u.protocol !== 'https:' || !HOST_RE.test(u.hostname) || u.username || u.password || u.port || u.search || u.hash ||
          !CERT_PATH.test(u.pathname) || certUrl !== `https://${u.hostname}${u.pathname}`) throw new Error('certificate URL refused');
        const at = now.getTime();
        let pending = inflight.get(certUrl);
        if (!pending) {
          if ((failedUntil.get(certUrl) ?? 0) > at) throw new SnsCertificateUnavailable('certificate fetch failed recently');
          if (at - windowStart >= FAILURE_WINDOW_MS || at < windowStart) { windowStart = at; failures = 0; }
          if (failures >= MAX_FAILURES_PER_WINDOW) throw new SnsCertificateUnavailable('certificate fetches throttled');
          if (inflight.size >= MAX_INFLIGHT) throw new SnsCertificateUnavailable('too many certificate fetches in flight');
          pending = load(certUrl).then(
            (c) => {
              failedUntil.delete(certUrl);
              cache.set(certUrl, c);
              while (cache.size > o.max) cache.delete(cache.keys().next().value as string);
              return c;
            },
            (e: unknown) => {
              failures += 1;
              failedUntil.set(certUrl, at + NEGATIVE_TTL_MS);
              while (failedUntil.size > MAX_NEGATIVE_ENTRIES) failedUntil.delete(failedUntil.keys().next().value as string);
              throw e;
            },
          ).finally(() => inflight.delete(certUrl));
          inflight.set(certUrl, pending);
        }
        cert = await pending;
      }
      if (now.getTime() < new Date(cert.validFrom).getTime() || now.getTime() > new Date(cert.validTo).getTime()) throw new Error('certificate outside its validity window');
      const key = cert.publicKey;
      if (key.asymmetricKeyType !== 'rsa') throw new Error('certificate key is not RSA');
      return key;
    },
  };
}

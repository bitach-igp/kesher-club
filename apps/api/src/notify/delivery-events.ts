// Delivery events reach the store (T-1426; T-1154 D4, D5, D7, D8). SES and End User Messaging publish through SNS to `POST /hooks/ses-events` and
// `/hooks/eum-sms-events`, the existing `providerWebhook` route and `WebhookRouter`. The verifier is T-1415's `verifySnsMessage`; what it stores is only the mapped
// event (T-1425), never the body, so a recipient's address or phone number never reaches `ops.inbound_event`. The processor records it in the delivery status store (T-1414)
// and confirms the SNS subscription with one GET of the SubscribeURL T-1415 passed.
import { DomainError, guarded, stdoutMetrics, type Metrics } from '@zuz/domain';
import { snsCertificates, verifySnsMessage, type DeliveryEvent, type SnsCertificates } from '@zuz/adapters';
import type { Delivery } from '@zuz/ports';
import type { ProviderBinding } from '../webhooks/handler.ts';
import type { InboundEvent } from '../webhooks/store.ts';
import type { Verified, WebhookVerifier } from '../webhooks/verify.ts';
import type { DeliveryStatusStore } from './delivery-status.ts';

export type DeliveryEventsProvider = 'ses-events' | 'eum-sms-events';

/** What `createApp` takes per provider: the topic that carries its events, and test seams for the certificate source and `fetch`. */
export interface DeliveryEventsOptions {
  topicArn: string;
  /** Test seam; the default fetches the signing certificate from the topic region's SNS host only. */
  certificates?: SnsCertificates;
  /** Test seam; the default is the global `fetch`. Used for the signing certificate and the subscription confirmation. */
  fetch?: typeof globalThis.fetch;
}

/** The stored payload of a verified delivery: T-1425's mapped event, a subscription to confirm, or nothing to do. */
export type StoredDeliveryEvent =
  | DeliveryEvent
  | { kind: 'subscription'; subscribeUrl: string }
  | { kind: 'ignored'; reason: 'unsubscribe' | 'no_subscribe_url' | 'malformed' };

/** The webhook provider name to the notify vendor name the store is keyed by, and the channel its events can describe. */
const VENDOR: Record<DeliveryEventsProvider, { name: 'ses' | 'eum-sms'; channel: Delivery['channel'] }> = {
  'ses-events': { name: 'ses', channel: 'email' },
  'eum-sms-events': { name: 'eum-sms', channel: 'sms' },
};

const CONFIRM_TIMEOUT_MS = 5_000;
const CERTIFICATES_KEPT = 16;

export interface DeliveryEventsBindingOptions {
  provider: DeliveryEventsProvider;
  topicArn: string;
  /** T-1425's parser for this provider's event body. */
  parse: (message: string) => DeliveryEvent;
  store: Pick<DeliveryStatusStore, 'record'>;
  certificates?: SnsCertificates | undefined;
  fetch?: typeof globalThis.fetch | undefined;
  /** The clock for `updated_at` (the app's clock; tests pin it). */
  now: () => Date;
  /** Where `notify.delivery_events.cert_unavailable` is counted (T-1427); stdout by default, as the inbound event store's. */
  metrics?: Metrics | undefined;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function deliveryEventsBinding(o: DeliveryEventsBindingOptions): ProviderBinding {
  const doFetch = o.fetch ?? globalThis.fetch;
  const certificates = o.certificates ?? snsCertificates({ fetch: doFetch, max: CERTIFICATES_KEPT });
  const vendor = VENDOR[o.provider];
  const metrics = guarded(o.metrics ?? stdoutMetrics);

  const verifier: WebhookVerifier = {
    async verify(headers, rawBody, now): Promise<Verified> {
      const v = await verifySnsMessage(rawBody, headers, now, { topicArn: o.topicArn, certificates });
      // A rejection stores nothing of the body (D5). The unverified MessageId comes back only when it already has the SNS shape; without one the router
      // refuses the delivery with 422 before anything is recorded, and counts it once (round 1).
      // The certificate could not be fetched just now: the message is not shown to be forged, so nothing is stored and the answer is a retryable 503 (SNS retries only 5xx and 429; a 401 would lose the event).
      // It is counted (T-1427, T-1426 review): nothing is stored for it, so an attacker burning the certificate budget would otherwise leave no trace. The label is the vendor name only.
      if (!v.ok && v.reason === 'cert_unavailable') {
        metrics.deliveryEventsCertUnavailable(vendor.name);
        throw new DomainError('PROVIDER_UNAVAILABLE', 'Signing certificate unavailable; retry');
      }
      if (!v.ok) return { ok: false, eventId: v.messageId ?? '', payload: null, reason: v.reason };
      if (v.type === 'Notification') return { ok: true, eventId: v.messageId, payload: safeParse(o.parse, v.message) satisfies StoredDeliveryEvent };
      if (v.type === 'UnsubscribeConfirmation') return { ok: true, eventId: v.messageId, payload: { kind: 'ignored', reason: 'unsubscribe' } satisfies StoredDeliveryEvent };
      const payload: StoredDeliveryEvent = v.subscribeUrl ? { kind: 'subscription', subscribeUrl: v.subscribeUrl } : { kind: 'ignored', reason: 'no_subscribe_url' };
      return { ok: true, eventId: v.messageId, payload };
    },
  };

  async function process(event: InboundEvent): Promise<void> {
    const p = event.payload;
    if (!isRecord(p) || typeof p['kind'] !== 'string') throw new Error('stored delivery event has an unknown shape');
    switch (p['kind']) {
      case 'ignored':
        return;
      case 'status': {
        const e = p as unknown as Extract<DeliveryEvent, { kind: 'status' }>;
        // An event for the other channel is a configuration mistake (the wrong topic on this route): recorded on the event, never written as a status.
        if (e.channel !== vendor.channel) throw new Error(`delivery event channel ${String(e.channel)} does not match ${o.provider} (${vendor.channel})`);
        await o.store.record({
          provider: vendor.name,
          vendorMessageId: e.vendorMessageId,
          channel: e.channel,
          status: e.status,
          ...(e.failureCode ? { failureCode: e.failureCode } : {}),
          occurredAt: new Date(e.occurredAt),
          now: o.now(),
        });
        return;
      }
      case 'subscription': {
        const url = p['subscribeUrl'];
        if (typeof url !== 'string') throw new Error('stored subscription has no URL');
        // Defence in depth: the verifier already checked the URL before it was stored; check it again before a request leaves (https, this topic's region host, ConfirmSubscription, this topic).
        if (!confirmable(url, o.topicArn)) return;
        // One GET. The error text is fixed: the URL carries the subscription token and must not reach the event row or a log line.
        let status: number;
        try {
          status = (await doFetch(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(CONFIRM_TIMEOUT_MS) })).status;
        } catch {
          throw new Error('SNS subscription confirmation request failed');
        }
        if (status < 200 || status > 299) throw new Error(`SNS subscription confirmation answered ${status}`);
        return;
      }
      default:
        throw new Error('stored delivery event has an unknown kind');
    }
  }

  return { verifier, process };
}

function safeParse(parse: (message: string) => DeliveryEvent, message: string): StoredDeliveryEvent {
  try {
    return parse(message);
  } catch {
    return { kind: 'ignored', reason: 'malformed' };
  }
}

/** The SubscribeURL is ours to GET only on the topic's own SNS host, over https, for ConfirmSubscription of this very topic. */
function confirmable(raw: string, topicArn: string): boolean {
  const region = /^arn:aws:sns:([a-z0-9-]+):\d{12}:/.exec(topicArn)?.[1];
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  return region !== undefined && u.protocol === 'https:' && u.username === '' && u.password === '' && u.port === '' && u.hash === '' &&
    u.hostname === `sns.${region}.amazonaws.com` && u.searchParams.get('Action') === 'ConfirmSubscription' && u.searchParams.get('TopicArn') === topicArn;
}

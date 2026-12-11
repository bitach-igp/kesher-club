// AWS End User Messaging SMS adapter (T-1151): NotifyPort for the `sms` channel through the
// `pinpoint-sms-voice-v2` API `SendTextMessage` (never Pinpoint campaigns, templates or SendOTPMessage).
// The API has no idempotency key, no message GET and no template rendering we use, so this adapter
// renders the template (`{{var}}`), dedupes by key and remembers what it sent, as the SES and Twilio
// adapters do. Bound by T-1152. `getDelivery` reads the delivery status store first when one is given
// (T-1427, events arrive through T-1426), then what `send` returned in this process; a store read that
// fails is PROVIDER_UNAVAILABLE, never a fallback. `send` never writes the store. The key dedupe is per process and per instance, in memory
// only: a send the API accepted whose response was lost maps to PROVIDER_UNAVAILABLE and the key is
// dropped, so a retry, a second ECS task or a restart can send a duplicate SMS (SendTextMessage has no
// idempotency key).
//
// Errors: handling keys off the SDK error `name`, plus the `Reason` enum and validation field names where
// the name alone cannot say (ConflictException covers an opted-out destination and many other conflicts).
// Those are closed codes, checked against a pattern; the vendor `message` is never read, because it can
// carry the number. No log line is written. Opt-out is only what the API reports on a send (a failed
// delivery, UNSUBSCRIBED); STOP-reply and opt-out list management are not handled here.
//
// UNCONFIRMED, gating production use and not this card: Israeli sender ID rules and registration, US 10DLC
// and toll-free verification for US numbers, Hebrew deliverability, and availability in `il-central-1`.
import { NotifyError, type Category, type Delivery, type Notification, type NotifyPort } from '@zuz/ports';
import type { EumSmsClientLike, EumSmsSendInput } from './client.ts';

/** Our template name to one body per locale, with `{{var}}` placeholders. Plain text: no escaping. */
export type EumSmsTemplates = Record<string, Record<'en' | 'he', string>>;

/** What `getDelivery` reads: structural, so the adapter imports no store (T-1154 D9). The store maps the vendor message id itself (D2). */
export interface EumSmsDeliveryStatusRead {
  latest(messageId: string): Promise<Delivery | undefined>;
}

export interface EumSmsOptions {
  client: EumSmsClientLike;
  /** Phone number, sender ID or pool (id or ARN) the messages are sent from. */
  originationIdentity: string;
  /** Optional: without it the send carries none and no event destination is attached (T-1154 needs it). */
  configurationSet?: string;
  templates: EumSmsTemplates;
  /** T-1427: the delivery status store (T-1154 D9). `getDelivery` asks it first, then falls back to what `send` returned in this process. Without it, only the latter. */
  deliveryStatus?: EumSmsDeliveryStatusRead;
}

const E164 = /^\+[1-9]\d{6,14}$/;

/** Own properties only: `{{constructor}}` must not render a function. A missing value renders empty. */
const render = (template: string, data: Record<string, string>): string => template.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => (Object.hasOwn(data, k) ? data[k]! : ''));

const MESSAGE_TYPE: Record<Category, EumSmsSendInput['MessageType']> = {
  security: 'TRANSACTIONAL',
  emergency: 'TRANSACTIONAL',
  money: 'TRANSACTIONAL',
  service: 'TRANSACTIONAL',
  marketing: 'PROMOTIONAL',
};

// GSM 03.38 basic set and extension table (an extension character costs two units).
const GSM_BASIC = new Set([...'@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà']);
const GSM_EXTENSION = new Set([...'\f^{}\\[~]|€']);

/**
 * Segment count for a body: GSM-7 is 160 units (153 once concatenated), UCS-2 is 70 (67). Any character
 * outside GSM-7, which is all of Hebrew, makes the whole message UCS-2 (UTF-16 units; an emoji is two).
 */
export function smsSegments(body: string): { encoding: 'GSM-7' | 'UCS-2'; units: number; segments: number } {
  const gsm = [...body].every((c) => GSM_BASIC.has(c) || GSM_EXTENSION.has(c));
  const units = gsm ? [...body].reduce((n, c) => n + (GSM_EXTENSION.has(c) ? 2 : 1), 0) : body.length;
  const [single, multi] = gsm ? [160, 153] : [70, 67];
  return { encoding: gsm ? 'GSM-7' : 'UCS-2', units, segments: units === 0 ? 0 : units <= single ? 1 : Math.ceil(units / multi) };
}

const CODE = /^[A-Z][A-Z_]{0,63}$/;
const code = (v: unknown): string | undefined => (typeof v === 'string' && CODE.test(v) ? v : undefined);
/** The API says the account or sender setup is wrong, not the message: an operator fixes it. */
const OPERATOR_REASONS = new Set(['CHANNEL_NOT_ENABLED', 'COUNTRY_NOT_ENABLED', 'DESTINATION_COUNTRY_BLOCKED', 'INTERNATIONAL_SENDING_NOT_SUPPORTED', 'INVALID_IDENTITY_FOR_DESTINATION_COUNTRY', 'SENDER_ID_NOT_REGISTERED', 'SENDER_ID_NOT_SUPPORTED', 'SENDER_ID_REQUIRES_REGISTRATION']);

type Failure = { kind: 'delivery'; failureCode: 'UNSUBSCRIBED' | 'INVALID_RECIPIENT' } | { kind: 'error'; code: 'VALIDATION_FAILED' | 'PROVIDER_UNAVAILABLE'; name: string };

function classify(e: unknown): Failure {
  const name = e instanceof Error && /^\w{1,64}$/.test(e.name) ? e.name : 'unknown';
  const reason = code((e as { Reason?: unknown } | null)?.Reason);
  if (name === 'ConflictException' && reason === 'DESTINATION_PHONE_NUMBER_OPTED_OUT') return { kind: 'delivery', failureCode: 'UNSUBSCRIBED' };
  if (name === 'ValidationException') {
    const fields = (e as { Fields?: unknown }).Fields;
    const destinationField = Array.isArray(fields) && fields.some((f: unknown) => /^destinationphonenumber$/i.test(String((f as { Name?: unknown } | null)?.Name)));
    if (reason === 'CANNOT_PARSE' || destinationField) return { kind: 'delivery', failureCode: 'INVALID_RECIPIENT' };
    if (!reason || !OPERATOR_REASONS.has(reason)) return { kind: 'error', code: 'VALIDATION_FAILED', name };
  }
  return { kind: 'error', code: 'PROVIDER_UNAVAILABLE', name };
}

export class EumSmsNotifyAdapter implements NotifyPort {
  private readonly opts: EumSmsOptions;
  private readonly attempts = new Map<string, Promise<Delivery>>();
  private readonly known = new Map<string, Delivery>();

  constructor(opts: EumSmsOptions) {
    this.opts = opts;
  }

  async send(n: Notification, idempotencyKey: string): Promise<Delivery> {
    if (n.channel !== 'sms') throw new NotifyError('UNSUPPORTED_CHANNEL', `End User Messaging SMS cannot send ${n.channel}`);
    if (!E164.test(n.to)) throw new NotifyError('VALIDATION_FAILED', 'Recipient must be E.164');
    const perLocale = Object.hasOwn(this.opts.templates, n.template) ? this.opts.templates[n.template] : undefined;
    const body = perLocale && Object.hasOwn(perLocale, n.locale) ? perLocale[n.locale] : undefined;
    if (body === undefined) throw new NotifyError('VALIDATION_FAILED', `Unknown template ${n.template}`);
    if (!Object.hasOwn(MESSAGE_TYPE, n.category)) throw new NotifyError('VALIDATION_FAILED', 'Unknown category');
    const prior = this.attempts.get(idempotencyKey);
    if (prior) return prior;
    // Kept for good on success or a failed delivery (a replay returns it); dropped on an error so a retry sends.
    const attempt = this.deliver(n, render(body, n.data), idempotencyKey);
    this.attempts.set(idempotencyKey, attempt);
    attempt.catch(() => this.attempts.delete(idempotencyKey));
    return attempt;
  }

  async getDelivery(messageId: string): Promise<Delivery> {
    const store = this.opts.deliveryStatus;
    if (store) {
      let row: Delivery | undefined;
      try {
        row = await store.latest(messageId);
      } catch {
        // The store's error text is never copied: it can carry the id or the driver's detail. A failed read is not read as "nothing recorded".
        throw new NotifyError('PROVIDER_UNAVAILABLE', 'End User Messaging SMS delivery status is unavailable');
      }
      if (row && row.channel === 'sms') return row;
    }
    const d = this.known.get(messageId);
    if (!d) throw new NotifyError('UNKNOWN_MESSAGE', 'Unknown message id');
    return d;
  }

  private async deliver(n: Notification, body: string, key: string): Promise<Delivery> {
    const input: EumSmsSendInput = {
      DestinationPhoneNumber: n.to,
      OriginationIdentity: this.opts.originationIdentity,
      MessageBody: body,
      MessageType: MESSAGE_TYPE[n.category],
      ...(this.opts.configurationSet ? { ConfigurationSetName: this.opts.configurationSet } : {}),
    };
    let d: Delivery;
    try {
      d = { messageId: (await this.opts.client.sendTextMessage(input)).messageId, channel: 'sms', status: 'sent' };
    } catch (e) {
      const f = classify(e);
      if (f.kind === 'error') throw new NotifyError(f.code, `End User Messaging SMS send failed (${f.name})`);
      d = { messageId: `eum_err_${key}`, channel: 'sms', status: 'failed', failureCode: f.failureCode };
    }
    this.known.set(d.messageId, d);
    return d;
  }
}

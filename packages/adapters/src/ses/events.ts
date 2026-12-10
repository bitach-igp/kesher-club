// Pure parser for SES configuration-set event publishing bodies (T-1425, T-1154 D5 and D6).
// The body is untrusted input: only the status, a failure code, the vendor message id and the event
// time leave this function. The recipient (destination, bouncedRecipients, complainedRecipients,
// commonHeaders) is dropped here, so it never reaches `ops.inbound_event`.
import type { Channel, Delivery } from '@zuz/ports';
import { isRecord, str } from '../json.ts';

export type DeliveryEvent =
  | {
      kind: 'status';
      vendorMessageId: string;
      channel: Channel;
      status: Delivery['status'];
      failureCode?: NonNullable<Delivery['failureCode']>;
      occurredAt: string;
    }
  | { kind: 'ignored'; reason: 'unknown_type' | 'not_final' | 'not_tracked' | 'malformed' };

const IGNORED = {
  malformed: { kind: 'ignored', reason: 'malformed' },
  unknown: { kind: 'ignored', reason: 'unknown_type' },
  notTracked: { kind: 'ignored', reason: 'not_tracked' },
} as const satisfies Record<string, DeliveryEvent>;

/** SES message ids are letters, digits and hyphens; at most 128 characters. */
const SES_MESSAGE_ID = /^[A-Za-z0-9-]{1,128}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

const own = (o: Record<string, unknown>, key: string): unknown => (Object.hasOwn(o, key) ? o[key] : undefined);
const ownRecord = (o: Record<string, unknown>, key: string): Record<string, unknown> | undefined => {
  const v = own(o, key);
  return isRecord(v) ? v : undefined;
};

/** A valid ISO 8601 date string as canonical ISO, else undefined. */
const isoTime = (v: unknown): string | undefined => {
  const s = str(v);
  if (s === undefined || !ISO_DATE.test(s)) return undefined;
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
};

// AWS lists the eventType values as "Bounce, Complaint, Delivery, Send, Reject, Open, Click, Rendering Failure,
// DeliveryDelay, Subscription": Rendering Failure is written with a space. Both spellings are kept so neither
// falls through to unknown_type.
// Source: https://docs.aws.amazon.com/ses/latest/dg/event-publishing-retrieving-sns-contents.html
const NOT_TRACKED = new Set(['Send', 'DeliveryDelay', 'Rendering Failure', 'RenderingFailure', 'Open', 'Click', 'Subscription']);
/** The block that carries each tracked type's own timestamp. */
const EVENT_BLOCK: Record<string, string> = { Delivery: 'delivery', Bounce: 'bounce', Complaint: 'complaint', Reject: 'reject' };

/** Map one SES event body (the SNS `Message` string) to a delivery event. Never throws. */
export function parseSesEvent(message: string): DeliveryEvent {
  let json: unknown;
  try {
    json = JSON.parse(message);
  } catch {
    return IGNORED.malformed;
  }
  if (!isRecord(json)) return IGNORED.malformed;
  const eventType = own(json, 'eventType');
  if (typeof eventType !== 'string') return IGNORED.malformed; // includes identity feedback (`notificationType`)
  if (NOT_TRACKED.has(eventType)) return IGNORED.notTracked;
  const block = Object.hasOwn(EVENT_BLOCK, eventType) ? EVENT_BLOCK[eventType] : undefined;
  if (block === undefined) return IGNORED.unknown;

  let status: Delivery['status'];
  let failureCode: Delivery['failureCode'];
  if (eventType === 'Delivery') status = 'sent';
  else {
    status = 'failed';
    if (eventType === 'Complaint') failureCode = 'UNSUBSCRIBED';
    else if (eventType === 'Reject') failureCode = 'PROVIDER_UNAVAILABLE';
    else {
      const bounceType = str(own(ownRecord(json, 'bounce') ?? {}, 'bounceType'));
      if (bounceType === 'Permanent') failureCode = 'INVALID_RECIPIENT';
      else if (bounceType === 'Transient' || bounceType === 'Undetermined') failureCode = 'PROVIDER_UNAVAILABLE';
      else return IGNORED.malformed; // a bounce of unknown kind is never guessed
    }
  }

  const mail = ownRecord(json, 'mail');
  const id = mail ? own(mail, 'messageId') : undefined;
  if (typeof id !== 'string' || !SES_MESSAGE_ID.test(id)) return IGNORED.malformed;

  // The event's own time when its block carries one, else the send time.
  const blockTime = own(ownRecord(json, block) ?? {}, 'timestamp');
  const occurredAt = isoTime(blockTime !== undefined ? blockTime : mail ? own(mail, 'timestamp') : undefined);
  if (occurredAt === undefined) return IGNORED.malformed;

  return { kind: 'status', vendorMessageId: id, channel: 'email', status, ...(failureCode ? { failureCode } : {}), occurredAt };
}

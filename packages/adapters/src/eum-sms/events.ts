// Pure parser for AWS End User Messaging SMS event bodies (T-1425, T-1154 D5 and D6).
// The body is untrusted input: only the status, a failure code, the vendor message id and the event
// time leave this function. Both phone numbers are dropped here, so they never reach `ops.inbound_event`.
import type { Delivery } from '@zuz/ports';
import { isRecord } from '../json.ts';
import type { DeliveryEvent } from '../ses/events.ts';

type Outcome = { status: Delivery['status']; failureCode?: NonNullable<Delivery['failureCode']> };

const SENT: Outcome = { status: 'sent' };
const QUEUED: Outcome = { status: 'queued' };
const failed = (failureCode: NonNullable<Delivery['failureCode']>): Outcome => ({ status: 'failed', failureCode });
const PROVIDER = failed('PROVIDER_UNAVAILABLE');

/** Decided by the event type alone. */
const DIRECT: Record<string, Outcome> = {
  TEXT_DELIVERED: SENT,
  TEXT_SUCCESSFUL: SENT,
  TEXT_QUEUED: QUEUED,
  TEXT_PENDING: QUEUED,
  TEXT_INVALID: failed('INVALID_RECIPIENT'),
  TEXT_BLOCKED: failed('UNSUBSCRIBED'), // the device blocks the sender
  TEXT_CARRIER_BLOCKED: PROVIDER,
  TEXT_SPAM: PROVIDER,
  TEXT_PROTECT_BLOCKED: PROVIDER,
  TEXT_INVALID_MESSAGE: PROVIDER,
};
/** A failure only when `isFinal` is true; otherwise the carrier may still deliver. */
const IF_FINAL = new Set(['TEXT_TTL_EXPIRED', 'TEXT_UNREACHABLE', 'TEXT_CARRIER_UNREACHABLE', 'TEXT_UNKNOWN']);

/** Our send returns a UUID-like message id; at most 128 characters. */
const EUM_MESSAGE_ID = /^[A-Za-z0-9]{8}(-[A-Za-z0-9]{4}){3}-[A-Za-z0-9]{12}$/;

const own = (o: Record<string, unknown>, key: string): unknown => (Object.hasOwn(o, key) ? o[key] : undefined);

/** Map one End User Messaging SMS event body (the SNS `Message` string) to a delivery event. Never throws. */
export function parseEumSmsEvent(message: string): DeliveryEvent {
  let json: unknown;
  try {
    json = JSON.parse(message);
  } catch {
    return { kind: 'ignored', reason: 'malformed' };
  }
  if (!isRecord(json)) return { kind: 'ignored', reason: 'malformed' };
  const eventType = own(json, 'eventType');
  if (typeof eventType !== 'string') return { kind: 'ignored', reason: 'malformed' };

  let outcome: Outcome | undefined;
  if (Object.hasOwn(DIRECT, eventType)) outcome = DIRECT[eventType];
  else if (IF_FINAL.has(eventType)) {
    if (own(json, 'isFinal') !== true) return { kind: 'ignored', reason: 'not_final' };
    outcome = PROVIDER;
  } else if (eventType.startsWith('VOICE_') || eventType.startsWith('MEDIA_')) return { kind: 'ignored', reason: 'not_tracked' };
  if (!outcome) return { kind: 'ignored', reason: 'unknown_type' };

  const id = own(json, 'messageId');
  if (typeof id !== 'string' || id.length > 128 || !EUM_MESSAGE_ID.test(id)) return { kind: 'ignored', reason: 'malformed' };
  const ts = own(json, 'eventTimestamp');
  const date = typeof ts === 'number' && Number.isFinite(ts) && ts > 0 ? new Date(ts) : undefined;
  if (!date || Number.isNaN(date.getTime())) return { kind: 'ignored', reason: 'malformed' };

  return {
    kind: 'status',
    vendorMessageId: id,
    channel: 'sms',
    status: outcome.status,
    ...(outcome.failureCode ? { failureCode: outcome.failureCode } : {}),
    occurredAt: date.toISOString(),
  };
}

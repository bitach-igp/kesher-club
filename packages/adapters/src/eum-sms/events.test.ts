import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { parseEumSmsEvent } from './events.ts';

const PHONE = '+972500000001';
const ORIGIN = '+972500000002';
const MSG_ID = '862a8790-60c0-4430-9b2b-658bdexample';
const TS = 1_786_000_000_000;

/** Bodies shaped like the End User Messaging SMS example event; both phone numbers are in every one. */
const ev = (eventType: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    eventType,
    eventVersion: '1.0',
    eventTimestamp: TS,
    isFinal: true,
    originationPhoneNumber: ORIGIN,
    destinationPhoneNumber: PHONE,
    isInternationalSend: true,
    mcc: '425',
    mnc: '01',
    messageId: MSG_ID,
    messageRequestTimestamp: TS - 300,
    messageEncoding: 'GSM',
    messageType: 'TRANSACTIONAL',
    messageStatus: 'SUCCESSFUL',
    messageStatusDescription: `Message accepted for ${PHONE}`,
    context: { account: 'zuz' },
    totalMessageParts: 1,
    ...extra,
  });

const ISO = new Date(TS).toISOString();
const SENT = { status: 'sent' };
const QUEUED = { status: 'queued' };
const failed = (failureCode: string) => ({ status: 'failed', failureCode });
const TABLE: [string, object][] = [
  ['TEXT_DELIVERED', SENT],
  ['TEXT_SUCCESSFUL', SENT],
  ['TEXT_QUEUED', QUEUED],
  ['TEXT_PENDING', QUEUED],
  ['TEXT_INVALID', failed('INVALID_RECIPIENT')],
  ['TEXT_BLOCKED', failed('UNSUBSCRIBED')],
  ['TEXT_CARRIER_BLOCKED', failed('PROVIDER_UNAVAILABLE')],
  ['TEXT_SPAM', failed('PROVIDER_UNAVAILABLE')],
  ['TEXT_PROTECT_BLOCKED', failed('PROVIDER_UNAVAILABLE')],
  ['TEXT_INVALID_MESSAGE', failed('PROVIDER_UNAVAILABLE')],
];
const CONDITIONAL = ['TEXT_TTL_EXPIRED', 'TEXT_UNREACHABLE', 'TEXT_CARRIER_UNREACHABLE', 'TEXT_UNKNOWN'];
const ALL = [...TABLE.map(([t]) => t), ...CONDITIONAL];

describe('parseEumSmsEvent (T-1425 M1)', () => {
  it.each(TABLE)('%s maps to the table row', (type, expected) => {
    expect(parseEumSmsEvent(ev(type))).toMatchObject({ kind: 'status', vendorMessageId: MSG_ID, channel: 'sms', occurredAt: ISO, ...expected });
  });

  it.each(CONDITIONAL)('%s is failed PROVIDER_UNAVAILABLE when final', (type) => {
    expect(parseEumSmsEvent(ev(type, { isFinal: true }))).toMatchObject({ kind: 'status', status: 'failed', failureCode: 'PROVIDER_UNAVAILABLE' });
  });

  it.each(CONDITIONAL)('%s is ignored not_final when not final or isFinal is missing', (type) => {
    expect(parseEumSmsEvent(ev(type, { isFinal: false }))).toEqual({ kind: 'ignored', reason: 'not_final' });
    expect(parseEumSmsEvent(ev(type, { isFinal: undefined }))).toEqual({ kind: 'ignored', reason: 'not_final' });
    expect(parseEumSmsEvent(ev(type, { isFinal: 'true' }))).toEqual({ kind: 'ignored', reason: 'not_final' });
  });

  it.each(['VOICE_INITIATED', 'VOICE_COMPLETED', 'MEDIA_DELIVERED', 'MEDIA_PENDING'])('%s is ignored as not_tracked', (t) => {
    expect(parseEumSmsEvent(ev(t))).toEqual({ kind: 'ignored', reason: 'not_tracked' });
  });

  it('RATE_LIMITED is not an event outcome', () => {
    expect(parseEumSmsEvent(ev('RATE_LIMITED'))).toEqual({ kind: 'ignored', reason: 'unknown_type' });
  });
});

describe('parseEumSmsEvent keeps no phone number (T-1425 M2)', () => {
  const FORBIDDEN = [PHONE, ORIGIN, '972500', 'destination', 'originationPhoneNumber', 'destinationPhoneNumber'];
  it.each(ALL)('%s output has no recipient data', (type) => {
    const out = JSON.stringify(parseEumSmsEvent(ev(type)));
    for (const f of FORBIDDEN) expect(out).not.toContain(f);
  });
  it('a status output has only the known keys', () => {
    expect(Object.keys(parseEumSmsEvent(ev('TEXT_INVALID'))).sort()).toEqual(['channel', 'failureCode', 'kind', 'occurredAt', 'status', 'vendorMessageId']);
  });
});

describe('parseEumSmsEvent refuses what it cannot trust (T-1425 M3)', () => {
  const cases: [string, string, string][] = [
    ['unknown eventType', ev('TEXT_TELEPORTED'), 'unknown_type'],
    ['lowercase eventType', ev('text_delivered'), 'unknown_type'],
    ['missing eventType', ev('x', { eventType: undefined }), 'malformed'],
    ['non-string eventType', ev('x', { eventType: 5 }), 'malformed'],
    ['non-string id', ev('TEXT_INVALID', { messageId: 12345678 }), 'malformed'],
    ['missing id', ev('TEXT_INVALID', { messageId: undefined }), 'malformed'],
    ['over-long id', ev('TEXT_INVALID', { messageId: 'a'.repeat(129) }), 'malformed'],
    ['id that is not UUID-like', ev('TEXT_INVALID', { messageId: 'not an id' }), 'malformed'],
    ['bad timestamp', ev('TEXT_INVALID', { eventTimestamp: 'yesterday' }), 'malformed'],
    ['NaN-like timestamp', ev('TEXT_INVALID', { eventTimestamp: 1e30 }), 'malformed'],
    ['zero timestamp', ev('TEXT_INVALID', { eventTimestamp: 0 }), 'malformed'],
    ['negative timestamp', ev('TEXT_INVALID', { eventTimestamp: -1 }), 'malformed'],
    ['missing timestamp', ev('TEXT_INVALID', { eventTimestamp: undefined }), 'malformed'],
    ['invalid JSON', '{nope', 'malformed'],
    ['empty string', '', 'malformed'],
    ['JSON array', '[]', 'malformed'],
    ['JSON null', 'null', 'malformed'],
    ['__proto__ body', '{"__proto__":{"eventType":"TEXT_INVALID","messageId":"862a8790-60c0-4430-9b2b-658bdexample","eventTimestamp":1}}', 'malformed'],
  ];
  it.each(cases)('%s is ignored, never failed', (_n, message, reason) => {
    expect(parseEumSmsEvent(message)).toEqual({ kind: 'ignored', reason });
  });
  it('a non-string input does not throw', () => {
    expect(parseEumSmsEvent(undefined as unknown as string)).toEqual({ kind: 'ignored', reason: 'malformed' });
  });
});

describe('parseEumSmsEvent never throws (T-1425 M4)', () => {
  it('any JSON value gives one of the two kinds', () => {
    fc.assert(fc.property(fc.json(), (j) => ['status', 'ignored'].includes(parseEumSmsEvent(j).kind)));
  });
  it('any string gives one of the two kinds', () => {
    fc.assert(fc.property(fc.string(), (s) => ['status', 'ignored'].includes(parseEumSmsEvent(s).kind)));
  });
  it('any unknown eventType is never a failure', () => {
    const known = new Set(ALL);
    fc.assert(
      fc.property(
        fc.string().filter((s) => !known.has(s) && !s.startsWith('VOICE_') && !s.startsWith('MEDIA_')),
        (t) => {
          expect(parseEumSmsEvent(ev(t))).toEqual({ kind: 'ignored', reason: 'unknown_type' });
        },
      ),
    );
  });
});

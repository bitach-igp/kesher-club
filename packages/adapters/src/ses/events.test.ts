import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { parseSesEvent } from './events.ts';

const RECIPIENT = 'member.example@example.invalid';
const MSG_ID = 'EXAMPLE7c191be45-e9aedb9a-02f9-4d12-a87d-dd0099a07f8a-000000';
const MAIL_TS = '2026-12-10T08:00:00.000Z';
const EVENT_TS = '2026-12-10T08:00:05.250Z';

/** Bodies shaped like the SES configuration-set event publishing examples; the recipient is in every one. */
const mail = (extra: Record<string, unknown> = {}) => ({
  timestamp: MAIL_TS,
  source: 'no-reply@example.invalid',
  sendingAccountId: '123456789012',
  messageId: MSG_ID,
  destination: [RECIPIENT],
  commonHeaders: { from: ['ZuZ <no-reply@example.invalid>'], to: [RECIPIENT], subject: 'Hello' },
  tags: { 'ses:configuration-set': ['zuz'] },
  ...extra,
});
const body = (eventType: string, extra: Record<string, unknown> = {}) => JSON.stringify({ eventType, mail: mail(), ...extra });

const bounce = (bounceType: string) => ({
  bounce: {
    bounceType,
    bounceSubType: 'General',
    bouncedRecipients: [{ emailAddress: RECIPIENT, action: 'failed', status: '5.1.1', diagnosticCode: `smtp; 550 ${RECIPIENT} unknown` }],
    timestamp: EVENT_TS,
    feedbackId: 'feedback-1',
    reportingMTA: 'dsn; mta.example.invalid',
  },
});

type Row = [string, string, unknown];
const ROWS: Row[] = [
  ['Delivery', body('Delivery', { delivery: { timestamp: EVENT_TS, recipients: [RECIPIENT], smtpResponse: '250 OK', processingTimeMillis: 500 } }), { status: 'sent' }],
  ['Bounce Permanent', body('Bounce', bounce('Permanent')), { status: 'failed', failureCode: 'INVALID_RECIPIENT' }],
  ['Bounce Transient', body('Bounce', bounce('Transient')), { status: 'failed', failureCode: 'PROVIDER_UNAVAILABLE' }],
  ['Bounce Undetermined', body('Bounce', bounce('Undetermined')), { status: 'failed', failureCode: 'PROVIDER_UNAVAILABLE' }],
  [
    'Complaint',
    body('Complaint', { complaint: { complainedRecipients: [{ emailAddress: RECIPIENT }], timestamp: EVENT_TS, complaintFeedbackType: 'abuse', feedbackId: 'f-2' } }),
    { status: 'failed', failureCode: 'UNSUBSCRIBED' },
  ],
  ['Reject', body('Reject', { reject: { reason: 'Bad content' } }), { status: 'failed', failureCode: 'PROVIDER_UNAVAILABLE' }],
];

describe('parseSesEvent (T-1425 M1)', () => {
  it.each(ROWS)('%s maps to the table row', (_name, message, expected) => {
    expect(parseSesEvent(message)).toMatchObject({ kind: 'status', vendorMessageId: MSG_ID, channel: 'email', ...(expected as object) });
  });

  it('uses the event time, else mail.timestamp, as an ISO string', () => {
    expect(parseSesEvent(ROWS[1]![1])).toMatchObject({ occurredAt: EVENT_TS });
    expect(parseSesEvent(ROWS[5]![1])).toMatchObject({ occurredAt: MAIL_TS });
  });

  it.each(['Send', 'DeliveryDelay', 'Rendering Failure', 'Open', 'Click', 'Subscription'])('%s is ignored as not_tracked', (t) => {
    expect(parseSesEvent(body(t))).toEqual({ kind: 'ignored', reason: 'not_tracked' });
  });

  it('the unspaced RenderingFailure is also not_tracked', () => {
    expect(parseSesEvent(body('RenderingFailure'))).toEqual({ kind: 'ignored', reason: 'not_tracked' });
  });

  it('a notificationType body (identity feedback) is malformed', () => {
    expect(parseSesEvent(JSON.stringify({ notificationType: 'Bounce', mail: mail(), ...bounce('Permanent') }))).toEqual({ kind: 'ignored', reason: 'malformed' });
  });
});

describe('parseSesEvent keeps no recipient (T-1425 M2)', () => {
  const FORBIDDEN = [RECIPIENT, 'example.invalid', 'destination', 'bouncedRecipients', 'complainedRecipients', 'commonHeaders', 'originationPhoneNumber', 'emailAddress'];
  it.each(ROWS)('%s output has no recipient data', (_name, message) => {
    const out = JSON.stringify(parseSesEvent(message));
    for (const f of FORBIDDEN) expect(out).not.toContain(f);
  });
  it('a status output has only the five known keys', () => {
    const out = parseSesEvent(ROWS[1]![1]);
    expect(Object.keys(out).sort()).toEqual(['channel', 'failureCode', 'kind', 'occurredAt', 'status', 'vendorMessageId']);
  });
});

describe('parseSesEvent refuses what it cannot trust (T-1425 M3)', () => {
  const ev = (o: Record<string, unknown>) => JSON.stringify({ eventType: 'Delivery', mail: mail(), delivery: { timestamp: EVENT_TS }, ...o });
  const cases: [string, string, string][] = [
    ['unknown eventType', body('Teleport'), 'unknown_type'],
    ['lowercase eventType', body('delivery'), 'unknown_type'],
    ['missing eventType', JSON.stringify({ mail: mail() }), 'malformed'],
    ['non-string eventType', ev({ eventType: 7 }), 'malformed'],
    ['non-string id', ev({ mail: mail({ messageId: 42 }) }), 'malformed'],
    ['missing mail', ev({ mail: undefined }), 'malformed'],
    ['over-long id', ev({ mail: mail({ messageId: 'a'.repeat(129) }) }), 'malformed'],
    ['id with odd characters', ev({ mail: mail({ messageId: 'abc def<script>' }) }), 'malformed'],
    ['bad timestamp', ev({ delivery: { timestamp: 'not a date' } }), 'malformed'],
    ['numeric timestamp', ev({ delivery: { timestamp: 12 } }), 'malformed'],
    ['bounce without bounceType', body('Bounce', { bounce: { timestamp: EVENT_TS } }), 'malformed'],
    ['bounce with unknown bounceType', body('Bounce', bounce('Weird')), 'malformed'],
    ['invalid JSON', '{nope', 'malformed'],
    ['empty string', '', 'malformed'],
    ['JSON array', '[]', 'malformed'],
    ['JSON null', 'null', 'malformed'],
    ['JSON string', '"Delivery"', 'malformed'],
    ['__proto__ body', '{"__proto__":{"eventType":"Delivery","mail":{"messageId":"abcdefgh"}}}', 'malformed'],
    ['__proto__ inside mail', '{"eventType":"Delivery","mail":{"__proto__":{"messageId":"abcdefgh"}}}', 'malformed'],
  ];
  it.each(cases)('%s is ignored, never failed', (_n, message, reason) => {
    expect(parseSesEvent(message)).toEqual({ kind: 'ignored', reason });
  });
  it('a non-string input does not throw', () => {
    expect(parseSesEvent(undefined as unknown as string)).toEqual({ kind: 'ignored', reason: 'malformed' });
  });
});

describe('parseSesEvent never throws (T-1425 M4)', () => {
  it('any JSON value gives one of the two kinds', () => {
    fc.assert(
      fc.property(fc.json(), (j) => {
        const out = parseSesEvent(j);
        expect(['status', 'ignored']).toContain(out.kind);
      }),
    );
  });
  it('any string gives one of the two kinds', () => {
    fc.assert(fc.property(fc.string(), (s) => ['status', 'ignored'].includes(parseSesEvent(s).kind)));
  });
  it('any unknown eventType is never a failure', () => {
    const known = new Set(['Delivery', 'Bounce', 'Complaint', 'Reject', 'Send', 'DeliveryDelay', 'Rendering Failure', 'RenderingFailure', 'Open', 'Click', 'Subscription']);
    fc.assert(
      fc.property(fc.string().filter((s) => !known.has(s)), (t) => {
        expect(parseSesEvent(body(t, bounce('Permanent')))).toEqual({ kind: 'ignored', reason: 'unknown_type' });
      }),
    );
  });
});

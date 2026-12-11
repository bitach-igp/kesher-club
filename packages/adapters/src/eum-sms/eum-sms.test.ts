import { afterEach, describe, expect, it, vi } from 'vitest';
import { notifyContract } from '@zuz/ports/contracts';
import type { Delivery, Notification } from '@zuz/ports';
import { EumSmsNotifyAdapter, smsSegments, type EumSmsTemplates } from './eum-sms.ts';
import { createEumSmsClient, eumSmsSdkClient, wrapEumSms, type EumSmsClientLike, type EumSmsSendInput } from './client.ts';

const GOOD = '+972501234567';
const OUTAGE = '+972509999999';
const named = (name: string, extra: Record<string, unknown> = {}, message = `boom ${GOOD}`): Error => Object.assign(new Error(message), { name }, extra);

/** A fake End User Messaging SMS: counts accepted sends, throws the SDK's error names for chosen destinations. */
function fakeEum(failures: Record<string, Error> = {}) {
  const calls: EumSmsSendInput[] = [];
  const client: EumSmsClientLike = {
    async sendTextMessage(input) {
      if (input.DestinationPhoneNumber === OUTAGE) throw new TypeError(`fetch failed for ${OUTAGE}`);
      const failure = failures[input.DestinationPhoneNumber];
      if (failure) throw failure;
      calls.push(input);
      return { messageId: `eum-msg-${calls.length}` };
    },
  };
  return { client, calls };
}

const templates: EumSmsTemplates = {
  'money.received': { en: '{{from}} sent you {{amount}}', he: 'קיבלת {{amount}} מ{{from}}' },
  hostile: { en: 'Hi {{from}}', he: 'x' },
};
const make = (opts: { configurationSet?: string; failures?: Record<string, Error> } = {}) => {
  const f = fakeEum(opts.failures);
  return { ...f, adapter: new EumSmsNotifyAdapter({ client: f.client, originationIdentity: 'pool-0123', templates, ...(opts.configurationSet ? { configurationSet: opts.configurationSet } : {}) }) };
};
const n = (over: Partial<Notification> = {}): Notification => ({ channel: 'sms', to: GOOD, template: 'money.received', locale: 'en', data: { amount: '₪50', from: 'Dani' }, category: 'money', ...over });

notifyContract('eum-sms', () => make().adapter, { channel: 'sms', goodRecipient: GOOD, badRecipient: '0501234567', outageRecipient: OUTAGE });

afterEach(() => vi.restoreAllMocks());

describe('EumSmsNotifyAdapter', () => {
  it('sends once per key: a replay returns the first delivery and the fake counts one call', async () => {
    const { adapter, calls } = make();
    const a = await adapter.send(n(), 'key-12345678');
    const b = await adapter.send(n(), 'key-12345678');
    expect(b).toEqual(a);
    expect(a).toMatchObject({ messageId: 'eum-msg-1', channel: 'sms', status: 'sent' });
    expect(calls).toHaveLength(1);
    expect(await adapter.getDelivery(a.messageId)).toEqual(a);
  });

  it('collapses concurrent sends of one key into a single call, and a failed send is not remembered', async () => {
    const { adapter, calls } = make();
    const [a, b] = await Promise.all([adapter.send(n(), 'key-concurrent'), adapter.send(n(), 'key-concurrent')]);
    expect(b).toEqual(a);
    expect(calls).toHaveLength(1);

    const sent: EumSmsSendInput[] = [];
    let down = true;
    const flaky = new EumSmsNotifyAdapter({ client: { sendTextMessage: async (i) => (down ? Promise.reject(named('ThrottlingException')) : (sent.push(i), { messageId: 'm-ok' })) }, originationIdentity: 'pool-0123', templates });
    await expect(flaky.send(n(), 'key-retry-123')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    down = false;
    await expect(flaky.send(n(), 'key-retry-123')).resolves.toMatchObject({ messageId: 'm-ok', status: 'sent' });
    expect(sent).toHaveLength(1);
  });

  it('refuses a category that is not one of ours, including an inherited name, before anything is sent', async () => {
    const { adapter, calls } = make();
    for (const category of ['constructor', 'toString', '__proto__', 'nope']) {
      await expect(adapter.send(n({ category: category as Notification['category'] }), `key-bad-cat-${category}`)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    }
    expect(calls).toHaveLength(0);
  });

  it('reaches the client with the origination identity, a rendered body and the right message type per category', async () => {
    const { adapter, calls } = make();
    await adapter.send(n(), 'key-render-123');
    expect(calls[0]).toEqual({ DestinationPhoneNumber: GOOD, OriginationIdentity: 'pool-0123', MessageBody: 'Dani sent you ₪50', MessageType: 'TRANSACTIONAL' });
    const types: Record<string, string> = {};
    for (const category of ['security', 'emergency', 'money', 'service', 'marketing'] as const) {
      await adapter.send(n({ category }), `key-cat-${category}`);
      types[category] = calls.at(-1)!.MessageType;
    }
    expect(types).toEqual({ security: 'TRANSACTIONAL', emergency: 'TRANSACTIONAL', money: 'TRANSACTIONAL', service: 'TRANSACTIONAL', marketing: 'PROMOTIONAL' });
  });

  it('passes the configuration set only when set', async () => {
    const without = make();
    await without.adapter.send(n(), 'key-noconf-12');
    expect('ConfigurationSetName' in without.calls[0]!).toBe(false);
    const withSet = make({ configurationSet: 'zuz-sms-events' });
    await withSet.adapter.send(n(), 'key-conf-12345');
    expect(withSet.calls[0]!.ConfigurationSetName).toBe('zuz-sms-events');
  });

  it('delivers a Hebrew body to the client unmodified, and leaves untrusted data as plain text', async () => {
    const { adapter, calls } = make();
    await adapter.send(n({ locale: 'he' }), 'key-he-12345');
    expect(calls[0]!.MessageBody).toBe('קיבלת ₪50 מDani');
    const from = '<b>x</b>\r\nSTOP {{amount}}';
    await adapter.send(n({ template: 'hostile', data: { from } }), 'key-hostile-1');
    expect(calls[1]!.MessageBody).toBe(`Hi ${from}`);
  });

  it('treats a placeholder named like an object property as missing', async () => {
    const { adapter, calls } = make();
    await adapter.send(n({ template: 'hostile', data: {} }), 'key-proto-123');
    expect(calls[0]!.MessageBody).toBe('Hi ');
  });

  it('rejects an unknown template or locale, a non-sms channel and a non-E.164 number with typed errors', async () => {
    const { adapter, calls } = make();
    await expect(adapter.send(n({ template: 'nope' }), 'key-tpl-12345')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(adapter.send(n({ template: 'constructor' }), 'key-tpl-ctor-1')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    for (const locale of ['fr', 'constructor', '__proto__', 'toString']) {
      await expect(adapter.send(n({ locale: locale as 'en' }), `key-loc-${locale}`)).rejects.toMatchObject({ name: 'NotifyError', code: 'VALIDATION_FAILED' });
    }
    await expect(adapter.send(n({ channel: 'whatsapp' }), 'key-chan-1234')).rejects.toMatchObject({ code: 'UNSUPPORTED_CHANNEL' });
    await expect(adapter.send(n({ channel: 'email', to: 'a@b.example' }), 'key-chan-5678')).rejects.toMatchObject({ code: 'UNSUPPORTED_CHANNEL' });
    await expect(adapter.send(n({ to: '+972501234567\r\n+972500000000' }), 'key-crlf-1234')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(calls).toHaveLength(0);
  });

  it('an opted-out destination is a failed delivery with UNSUBSCRIBED, remembered for the key', async () => {
    const conflict = named('ConflictException', { Reason: 'DESTINATION_PHONE_NUMBER_OPTED_OUT' });
    const { adapter } = make({ failures: { [GOOD]: conflict } });
    const d = await adapter.send(n(), 'key-optout-123');
    expect(d).toMatchObject({ channel: 'sms', status: 'failed', failureCode: 'UNSUBSCRIBED' });
    expect(JSON.stringify(d)).not.toContain(GOOD);
    expect(await adapter.getDelivery(d.messageId)).toEqual(d);
    expect(await adapter.send(n(), 'key-optout-123')).toEqual(d);
  });

  it('an invalid destination is a failed delivery with INVALID_RECIPIENT', async () => {
    for (const err of [named('ValidationException', { Reason: 'CANNOT_PARSE' }), named('ValidationException', { Reason: 'INVALID_PARAMETER', Fields: [{ Name: 'DestinationPhoneNumber', Message: GOOD }] })]) {
      const { adapter } = make({ failures: { [GOOD]: err } });
      await expect(adapter.send(n(), 'key-invalid-123')).resolves.toMatchObject({ status: 'failed', failureCode: 'INVALID_RECIPIENT' });
    }
  });

  it.each([
    ['ThrottlingException', {}],
    ['InternalServerException', {}],
    ['ServiceQuotaExceededException', { Reason: 'MONTHLY_SPEND_LIMIT_REACHED_FOR_TEXT' }],
    ['AccessDeniedException', { Reason: 'ACCOUNT_DISABLED' }],
    ['ResourceNotFoundException', {}],
    ['ConflictException', { Reason: 'DESTINATION_PHONE_NUMBER_NOT_VERIFIED' }],
    ['ValidationException', { Reason: 'SENDER_ID_NOT_REGISTERED' }],
    ['CredentialsProviderError', {}],
    ['TypeError', {}],
  ])('maps %s to PROVIDER_UNAVAILABLE and never echoes the number or the body', async (name, extra) => {
    const { adapter } = make({ failures: { [GOOD]: named(name, extra, `bad ${GOOD} Dani sent you`) } });
    const err = await adapter.send(n(), 'key-err-123456').catch((e: unknown) => e as Error);
    expect(err).toMatchObject({ name: 'NotifyError', code: 'PROVIDER_UNAVAILABLE' });
    expect((err as Error).message).not.toContain(GOOD);
    expect((err as Error).message).not.toContain('Dani');
  });

  it('maps any other message-level ValidationException to VALIDATION_FAILED', async () => {
    const { adapter } = make({ failures: { [GOOD]: named('ValidationException', { Reason: 'MAXIMUM_SIZE_EXCEEDED' }) } });
    await expect(adapter.send(n(), 'key-big-123456')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('writes nothing to the console, success or failure', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const { adapter } = make({ failures: { [GOOD]: named('ThrottlingException') } });
    await adapter.send(n(), 'key-log-123456').catch(() => undefined);
    await adapter.send(n({ to: '+972502222222' }), 'key-log-654321');
    for (const s of spies) expect(s).not.toHaveBeenCalled();
  });

  it('answers getDelivery for an unknown id with UNKNOWN_MESSAGE', async () => {
    await expect(make().adapter.getDelivery('nope')).rejects.toMatchObject({ code: 'UNKNOWN_MESSAGE' });
  });
});

describe('smsSegments', () => {
  it('counts GSM-7 at 160 then 153 a segment, and extension characters twice', () => {
    expect(smsSegments('')).toEqual({ encoding: 'GSM-7', units: 0, segments: 0 });
    expect(smsSegments('a'.repeat(160))).toEqual({ encoding: 'GSM-7', units: 160, segments: 1 });
    expect(smsSegments('a'.repeat(161))).toEqual({ encoding: 'GSM-7', units: 161, segments: 2 });
    expect(smsSegments('a'.repeat(306))).toMatchObject({ segments: 2 });
    expect(smsSegments('a'.repeat(307))).toMatchObject({ segments: 3 });
    expect(smsSegments('€'.repeat(80))).toEqual({ encoding: 'GSM-7', units: 160, segments: 1 });
  });

  it('counts Hebrew and any other non-GSM text as UCS-2: 70 a segment, then 67', () => {
    expect(smsSegments('ש'.repeat(70))).toEqual({ encoding: 'UCS-2', units: 70, segments: 1 });
    expect(smsSegments('ש'.repeat(71))).toEqual({ encoding: 'UCS-2', units: 71, segments: 2 });
    expect(smsSegments('ש'.repeat(134))).toMatchObject({ segments: 2 });
    expect(smsSegments('ש'.repeat(135))).toMatchObject({ segments: 3 });
    expect(smsSegments('a'.repeat(69) + '₪')).toEqual({ encoding: 'UCS-2', units: 70, segments: 1 });
    expect(smsSegments('😀')).toEqual({ encoding: 'UCS-2', units: 2, segments: 1 });
  });
});

describe('End User Messaging SMS client wrapper', () => {
  it('createEumSmsClient builds from a region alone, without a network call or credentials', () => {
    expect(typeof createEumSmsClient({ region: 'us-east-1' }).sendTextMessage).toBe('function');
  });

  it('the SDK client makes one attempt per send, so a lost response is never retried into a second SMS', async () => {
    await expect(eumSmsSdkClient({ region: 'us-east-1' }).config.maxAttempts()).resolves.toBe(1);
  });

  it('wrapEumSms sends a SendTextMessage command and returns the message id, or fails when none comes back', async () => {
    const seen: { name: string; input: unknown }[] = [];
    const sdk = (res: { MessageId?: string }) => ({ send: async (c: { constructor: { name: string }; input: unknown }) => (seen.push({ name: c.constructor.name, input: c.input }), res) });
    const input: EumSmsSendInput = { DestinationPhoneNumber: GOOD, OriginationIdentity: 'pool-0123', MessageBody: 'hi', MessageType: 'TRANSACTIONAL' };
    await expect(wrapEumSms(sdk({ MessageId: 'm1' })).sendTextMessage(input)).resolves.toEqual({ messageId: 'm1' });
    expect(seen).toEqual([{ name: 'SendTextMessageCommand', input }]);
    await expect(wrapEumSms(sdk({})).sendTextMessage(input)).rejects.toThrow('no MessageId');
  });
});


// T-1427: getDelivery reads the delivery status store first (T-1154 D9, D2, D3), then what send returned in this process.
describe('EumSmsNotifyAdapter getDelivery with a delivery status store (T-1427)', () => {
  const failedRow = (messageId: string): Delivery => ({ messageId, channel: 'sms', status: 'failed', failureCode: 'INVALID_RECIPIENT' });
  const fakeStore = (rows: Record<string, Delivery> = {}) => {
    const asked: string[] = [];
    return { asked, latest: async (id: string) => (asked.push(id), rows[id]) };
  };
  const withStore = (deliveryStatus: { latest(id: string): Promise<Delivery | undefined> }) => {
    const f = fakeEum();
    return { ...f, adapter: new EumSmsNotifyAdapter({ client: f.client, originationIdentity: 'pool-0123', templates, deliveryStatus }) };
  };

  it('A1 the store says failed after send: failed with that code; a fresh adapter over the same store answers the same; no row answers what send returned; an unknown id is UNKNOWN_MESSAGE', async () => {
    const store = fakeStore();
    const { adapter } = withStore(store);
    const sent = await adapter.send(n(), 'key-eum-1427');
    expect(await adapter.getDelivery(sent.messageId)).toEqual(sent); // no store row: what send returned
    const rows = { [sent.messageId]: failedRow(sent.messageId) };
    const withRow = withStore(fakeStore(rows)).adapter;
    expect(await withRow.getDelivery(sent.messageId)).toEqual({ messageId: sent.messageId, channel: 'sms', status: 'failed', failureCode: 'INVALID_RECIPIENT' });
    const live = new EumSmsNotifyAdapter({ client: fakeEum().client, originationIdentity: 'pool-0123', templates, deliveryStatus: fakeStore(rows) });
    expect(await live.getDelivery(sent.messageId)).toMatchObject({ status: 'failed', failureCode: 'INVALID_RECIPIENT' }); // fresh adapter, empty `known`
    await expect(withStore(fakeStore()).adapter.getDelivery('neither')).rejects.toMatchObject({ code: 'UNKNOWN_MESSAGE' });
  });

  it('A1 the store answer wins over the in-memory entry for the same send', async () => {
    const f = fakeEum();
    const rows: { current?: Delivery } = {};
    const adapter = new EumSmsNotifyAdapter({ client: f.client, originationIdentity: 'pool-0123', templates, deliveryStatus: { latest: async () => rows.current } });
    const sent = await adapter.send(n(), 'key-eum-1427b');
    rows.current = failedRow(sent.messageId);
    expect((await adapter.getDelivery(sent.messageId)).status).toBe('failed');
  });

  it('A3 a store that throws is PROVIDER_UNAVAILABLE and the message names no recipient and no id; a row for another channel is ignored', async () => {
    const f = fakeEum();
    const boom = new EumSmsNotifyAdapter({ client: f.client, originationIdentity: 'pool-0123', templates, deliveryStatus: { latest: async () => { throw new Error(`db down for ${GOOD}`); } } });
    const sent = await boom.send(n(), 'key-eum-1427c');
    const err = await boom.getDelivery(sent.messageId).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((err as Error).message).not.toContain(GOOD);
    expect((err as Error).message).not.toContain(sent.messageId);
    const other = new EumSmsNotifyAdapter({ client: f.client, originationIdentity: 'pool-0123', templates, deliveryStatus: { latest: async (id) => ({ messageId: id, channel: 'email', status: 'failed', failureCode: 'INVALID_RECIPIENT' }) } });
    const s2 = await other.send(n(), 'key-eum-1427d');
    expect(await other.getDelivery(s2.messageId)).toEqual(s2); // the email row is ignored: send's entry stands
    await expect(other.getDelivery('unknown-id')).rejects.toMatchObject({ code: 'UNKNOWN_MESSAGE' });
  });

  it('send never writes the store', async () => {
    const calls: string[] = [];
    const store = { latest: async (id: string) => (calls.push(id), undefined), record: () => { throw new Error('send must not write'); } };
    const { adapter } = withStore(store);
    await adapter.send(n(), 'key-eum-1427e');
    expect(calls).toEqual([]);
  });
});

// A4: the contract still holds with a store (an empty fake).
notifyContract('eum-sms+store', () => new EumSmsNotifyAdapter({ client: fakeEum().client, originationIdentity: 'pool-0123', templates, deliveryStatus: { latest: async () => undefined } }), { channel: 'sms', goodRecipient: GOOD, badRecipient: '0501234567', outageRecipient: OUTAGE });

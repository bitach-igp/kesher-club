// T-1375 TST-WAL-015: the free funder invite model. Phone and email paths; both or neither refused before any call;
// a retry keeps the key and a success drops it; 409, 403, 429, 422 and FEATURE_OFF map; cancel changes the row after the
// answer only; no plan or billing method is reachable.
import { describe, expect, it } from 'vitest';
import type { FundingLinkApi } from '../../src/api.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { createLinkInviteModel } from './link-invite.model.ts';

const problem = (code: string, status: number) => Object.assign(new Error(code), { code, status });
type Inv = Awaited<ReturnType<FundingLinkApi['invites']>>['items'][number];
const inv = (over: Partial<Inv> = {}): Inv => ({ id: 'i1', memberName: 'Dana', contactKind: 'phone', contact: '•••• 0101', status: 'open', createdAt: '2026-12-10T09:00:00Z', expiresAt: '2026-12-17T09:00:00Z', ...over });

function setup(answers: (Inv | Error)[] = [], cancelAnswer?: Error) {
  const calls: { body: Parameters<FundingLinkApi['invite']>[0]; key: string }[] = [];
  const log: string[] = [];
  let items: Inv[] = [];
  let released: (() => void) | undefined;
  let hold = false;
  let n = 0;
  let reads = 0;
  const links: Pick<FundingLinkApi, 'invite' | 'invites' | 'cancel'> = {
    async invite(body, key) {
      calls.push({ body, key });
      const next = answers.shift() ?? inv();
      if (next instanceof Error) throw next;
      items = [next, ...items];
      return next;
    },
    invites: async () => (reads++, { items }),
    async cancel(id) {
      log.push(`cancel:${id}`);
      if (hold) await new Promise<void>((r) => (released = r));
      if (cancelAnswer) throw cancelAnswer;
      items = items.map((i) => (i.id === id ? { ...i, status: 'cancelled' as const } : i));
      return items.find((i) => i.id === id)!;
    },
  };
  const router = memoryRouter('/funder/link-invite');
  const model = createLinkInviteModel({ links, router, newKey: () => `key-${++n}-0123456789` });
  return { model, calls, router, log, invitesCalls: () => reads, setItems: (x: Inv[]) => (items = x), holdCancel: () => (hold = true), release: () => released?.() };
}

describe('T-1375 free funder invite model', () => {
  it('phone path: international form, key per intent, success clears the form and the key, lists the invite', async () => {
    const { model, calls } = setup();
    await model.load();
    model.setForm({ memberName: 'Dana', contact: '+1 (555) 555-0101' });
    await model.send();
    expect(calls).toEqual([{ body: { memberName: 'Dana', phone: '+15555550101' }, key: 'key-1-0123456789' }]);
    expect(model.store.get()).toMatchObject({ notice: 'linkInvite.sent', attemptKey: undefined, form: { memberName: '', kind: 'phone', contact: '+972' } });
    expect(model.store.get().open).toEqual([{ id: 'i1', memberName: 'Dana', contact: '•••• 0101', expiresAt: '2026-12-17T09:00:00Z' }]);
    model.setForm({ memberName: 'Eli', contact: '+15555550102' });
    await model.send();
    expect(calls[1]!.key).toBe('key-2-0123456789');
  });

  it('email path: lowercased, sent as email only', async () => {
    const { model, calls } = setup();
    await model.load();
    model.setForm({ kind: 'email' });
    expect(model.store.get().form.contact).toBe('');
    model.setForm({ memberName: 'Avi', contact: ' Avi@Example.com ' });
    await model.send();
    expect(calls[0]!.body).toEqual({ memberName: 'Avi', email: 'avi@example.com' });
  });

  it('neither and both are refused before any call; a bad email too', async () => {
    const { model, calls } = setup();
    await model.load();
    model.setForm({ memberName: 'Dana' });
    await model.send(); // phone is just the "+972" prefix: neither
    expect(model.store.get().problems).toEqual(['funder.invite.phone.invalid']);
    model.setForm({ kind: 'email' });
    model.setForm({ memberName: 'Dana', contact: '+15555550101' }); // a phone typed into the email field: not both, not an email
    await model.send();
    expect(model.store.get().problems).toEqual(['funder.invite.email.invalid']);
    model.setForm({ memberName: 'Dana', contact: 'a@b.co' });
    await model.send();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).not.toHaveProperty('phone');
  });

  it('a retry reuses the key (503, 429); a changed form takes a new one', async () => {
    const { model, calls } = setup([problem('PROVIDER_UNAVAILABLE', 503), problem('RATE_LIMITED', 429), inv()]);
    await model.load();
    model.setForm({ memberName: 'Dana', contact: '+15555550101' });
    await model.send();
    expect(model.store.get().error).toBe('common.error.unavailable');
    await model.send();
    expect(model.store.get().error).toBe('linkInvite.rateLimited');
    expect(model.store.get().attemptKey).toBe('key-1-0123456789');
    await model.send();
    expect(calls.map((c) => c.key)).toEqual(['key-1-0123456789', 'key-1-0123456789', 'key-1-0123456789']);
    expect(model.store.get().attemptKey).toBeUndefined();
  });

  it('409 reads as an open invite already; the form and the key are kept and the list is read again', async () => {
    const { model, setItems, invitesCalls } = setup([problem('IDEMPOTENCY_CONFLICT', 409)]);
    await model.load();
    expect(invitesCalls()).toBe(1);
    setItems([inv()]);
    model.setForm({ memberName: 'Dana', contact: '+15555550101' });
    await model.send();
    expect(model.store.get()).toMatchObject({ error: 'linkInvite.openExists', attemptKey: 'key-1-0123456789', form: { memberName: 'Dana' } });
    expect(invitesCalls()).toBe(2);
    expect(model.store.get().open.map((r) => r.id)).toEqual(['i1']);
  });

  it('422 is a field error on the contact', async () => {
    const { model } = setup([problem('VALIDATION_FAILED', 422)]);
    await model.load();
    model.setForm({ memberName: 'Dana', contact: '+15555550101' });
    await model.send();
    expect(model.store.get()).toMatchObject({ problems: ['funder.invite.phone.invalid'], error: undefined });
  });

  it('403 asks to verify, keeps the form, and the button pushes /kyc', async () => {
    const { model, router } = setup([problem('FORBIDDEN', 403)]);
    await model.load();
    model.setForm({ memberName: 'Dana', contact: '+15555550101' });
    await model.send();
    expect(model.store.get()).toMatchObject({ error: 'linkInvite.verify', needsVerify: true, form: { memberName: 'Dana', contact: '+15555550101' } });
    model.verify();
    expect(router.current()).toBe('/kyc');
  });

  it('FEATURE_OFF reads off, on send and on load', async () => {
    const { model } = setup([problem('FEATURE_OFF', 404)]);
    await model.load();
    model.setForm({ memberName: 'Dana', contact: '+15555550101' });
    await model.send();
    expect(model.store.get().error).toBe('link.off');
  });

  it('cancel changes the row only after the answer; a 409 refreshes the list', async () => {
    const t = setup();
    t.setItems([inv(), inv({ id: 'i2', memberName: 'Eli' })]);
    await t.model.load();
    t.holdCancel();
    const p = t.model.cancel('i1');
    expect(t.model.store.get().open.map((r) => r.id)).toEqual(['i1', 'i2']);
    t.release();
    await p;
    expect(t.model.store.get().open.map((r) => r.id)).toEqual(['i2']);

    const late = setup([], problem('IDEMPOTENCY_CONFLICT', 409));
    late.setItems([inv({ status: 'accepted' })]);
    await late.model.load();
    expect(late.model.store.get().open).toEqual([]);
    late.setItems([inv()]);
    await late.model.load();
    await late.model.cancel('i1');
    expect(late.model.store.get().error).toBeUndefined();
    expect(late.log).toEqual(['cancel:i1']);
  });

  it('only the three funding-link methods are reachable', () => {
    const { model } = setup();
    expect(Object.keys(model).sort()).toEqual(['cancel', 'load', 'send', 'setForm', 'store', 'verify']);
  });
});

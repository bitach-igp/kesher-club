// T-1137 "My referral code": the model shows the active code and three counts, shares the code with neutral text only, replaces the code
// behind a confirm step, and handles FEATURE_OFF, the once-a-day limit and failures. Fixture data only.
import { describe, expect, it } from 'vitest';
import type { MyReferral, ReferralApi } from '../../src/api.ts';
import { COPY } from '../../src/i18n.ts';
import { createReferralModel, referralShareMessage } from './referral.model.ts';

const problem = (code: string, status: number) => Object.assign(new Error(code), { code, status });
const mineOf = (code: string | null, signUps = 0, verified = 0, firstTransfer = 0): MyReferral => ({ code, signUps, verified, firstTransfer });

function fakeApi(start: MyReferral, over: Partial<ReferralApi> = {}) {
  let current = start;
  const calls: string[] = [];
  const api: ReferralApi = {
    mine: async () => (calls.push('mine'), current),
    create: async () => (calls.push('create'), (current = current.code ? current : { ...current, code: 'KM7Q2XDA' })),
    rotate: async () => (calls.push('rotate'), (current = { ...current, code: 'T4HNW9RB' })),
    ...over,
  };
  return { api, calls, set: (m: MyReferral) => void (current = m) };
}

describe('loading', () => {
  it('shows the active code and the three counts, and nothing about who', async () => {
    const f = fakeApi(mineOf('KM7Q2XDA', 5, 3, 2));
    const m = createReferralModel({ referral: f.api, share: async () => undefined });
    expect(m.store.get().status).toBe('loading');
    await m.load();
    expect(m.store.get()).toMatchObject({ status: 'ready', code: 'KM7Q2XDA', signUps: 5, verified: 3, firstTransfer: 2, confirming: false });
    expect(Object.keys(m.store.get()).filter((k) => !['error', 'notice'].includes(k)).sort()).toEqual(['busy', 'code', 'confirming', 'firstTransfer', 'signUps', 'status', 'verified']);
    expect(f.calls).toEqual(['mine']);
  });

  it('has no code before one is made, and a read makes none', async () => {
    const f = fakeApi(mineOf(null));
    const m = createReferralModel({ referral: f.api, share: async () => undefined });
    await m.load();
    expect(m.store.get()).toMatchObject({ status: 'ready', code: null });
    expect(f.calls).toEqual(['mine']);
    await m.make();
    expect(m.store.get()).toMatchObject({ code: 'KM7Q2XDA', busy: false });
    expect(f.calls).toEqual(['mine', 'create']);
  });

  it('is off on FEATURE_OFF (no control), and an error with a retry on any other failure', async () => {
    const off = createReferralModel({ referral: fakeApi(mineOf(null), { mine: () => Promise.reject(problem('FEATURE_OFF', 404)) }).api, share: async () => undefined });
    await off.load();
    expect(off.store.get().status).toBe('off');
    const down = createReferralModel({ referral: fakeApi(mineOf(null), { mine: () => Promise.reject(new TypeError('offline')) }).api, share: async () => undefined });
    await down.load();
    expect(down.store.get()).toMatchObject({ status: 'error', error: 'common.error.generic' });
    const busy = createReferralModel({ referral: fakeApi(mineOf(null), { mine: () => Promise.reject(problem('PROVIDER_UNAVAILABLE', 503)) }).api, share: async () => undefined });
    await busy.load();
    expect(busy.store.get()).toMatchObject({ status: 'error', error: 'common.error.unavailable' });
  });
});

describe('sharing', () => {
  it('hands the share sheet the code and neutral text only: no reward, no amount, no product name, no link', async () => {
    const sent: string[] = [];
    for (const locale of ['en', 'he'] as const) {
      const m = createReferralModel({ referral: fakeApi(mineOf('KM7Q2XDA', 9, 9, 9)).api, share: async (x) => void sent.push(x), locale });
      await m.load();
      await m.shareCode();
    }
    expect(sent).toEqual([referralShareMessage('KM7Q2XDA', 'en'), referralShareMessage('KM7Q2XDA', 'he')]);
    expect(sent[0]).toBe('Use my code KM7Q2XDA when you sign up.');
    for (const message of sent) {
      expect(message).toContain('KM7Q2XDA');
      expect(message.replace('KM7Q2XDA', '')).not.toMatch(/https?:|www\.|\d|₪|\$|bonus|earn|reward|free|money|pay|שקל|בונוס|תגמול|חינם|תשלום/i);
    }
  });

  it('does nothing without a code, treats a closed sheet as nothing, and says so when the sheet cannot open', async () => {
    const sent: string[] = [];
    const none = createReferralModel({ referral: fakeApi(mineOf(null)).api, share: async (x) => void sent.push(x) });
    await none.load();
    await none.shareCode();
    expect(sent).toEqual([]);
    const m = createReferralModel({ referral: fakeApi(mineOf('KM7Q2XDA')).api, share: () => Promise.reject(new Error('no sheet')) });
    await m.load();
    await m.shareCode();
    expect(m.store.get()).toMatchObject({ code: 'KM7Q2XDA', error: 'referral.error.copy' });
    expect(JSON.stringify(m.store.get().error)).not.toContain('KM7Q2XDA');
  });

  it('keeps the share copy free of any product name or pay promise in both languages', () => {
    for (const key of Object.keys(COPY.en).filter((k) => k.startsWith('referral.')) as (keyof typeof COPY.en)[]) {
      for (const text of [COPY.en[key], COPY.he[key]]) expect(text, key).not.toMatch(/kesher|קשר|bonus|reward|commission|earn|cash|בונוס|תגמול|עמלה|הרוו/i);
    }
  });
});

describe('getting a new code', () => {
  it('asks first: nothing is replaced until the member confirms, and cancel leaves the code', async () => {
    const f = fakeApi(mineOf('KM7Q2XDA', 4, 2, 1));
    const m = createReferralModel({ referral: f.api, share: async () => undefined });
    await m.load();
    m.askRotate();
    expect(m.store.get().confirming).toBe(true);
    expect(f.calls).toEqual(['mine']);
    m.cancelRotate();
    expect(m.store.get()).toMatchObject({ confirming: false, code: 'KM7Q2XDA' });
    await m.confirmRotate();
    expect(f.calls).toEqual(['mine']);
  });

  it('replaces the code on confirm, keeps the counts of every code, and says so', async () => {
    const f = fakeApi(mineOf('KM7Q2XDA', 4, 2, 1));
    const m = createReferralModel({ referral: f.api, share: async () => undefined });
    await m.load();
    m.askRotate();
    await m.confirmRotate();
    expect(f.calls).toEqual(['mine', 'rotate']);
    expect(m.store.get()).toMatchObject({ code: 'T4HNW9RB', confirming: false, busy: false, notice: 'referral.rotated', signUps: 4, verified: 2, firstTransfer: 1 });
    // a second confirm without asking again does nothing
    await m.confirmRotate();
    expect(f.calls).toEqual(['mine', 'rotate']);
  });

  it('says to try tomorrow when the once-a-day limit answers, and keeps the code', async () => {
    const f = fakeApi(mineOf('KM7Q2XDA'), { rotate: () => Promise.reject(problem('LIMIT_EXCEEDED', 422)) });
    const m = createReferralModel({ referral: f.api, share: async () => undefined });
    await m.load();
    m.askRotate();
    await m.confirmRotate();
    expect(m.store.get()).toMatchObject({ code: 'KM7Q2XDA', confirming: false, busy: false, error: 'referral.error.tooSoon' });
  });

  it('hides everything when the flag turns off mid-way', async () => {
    const f = fakeApi(mineOf('KM7Q2XDA'), { rotate: () => Promise.reject(problem('FEATURE_OFF', 404)) });
    const m = createReferralModel({ referral: f.api, share: async () => undefined });
    await m.load();
    m.askRotate();
    await m.confirmRotate();
    expect(m.store.get().status).toBe('off');
  });

  it('reads the truth after a lost answer: a code that changed counts as done, one that did not shows the error', async () => {
    const lost = fakeApi(mineOf('KM7Q2XDA'));
    lost.api.rotate = async () => {
      lost.set(mineOf('T4HNW9RB'));
      throw new TypeError('connection lost');
    };
    const a = createReferralModel({ referral: lost.api, share: async () => undefined });
    await a.load();
    a.askRotate();
    await a.confirmRotate();
    expect(a.store.get()).toMatchObject({ code: 'T4HNW9RB', notice: 'referral.rotated', error: undefined });
    const failed = fakeApi(mineOf('KM7Q2XDA'), { rotate: () => Promise.reject(new TypeError('offline')) });
    const b = createReferralModel({ referral: failed.api, share: async () => undefined });
    await b.load();
    b.askRotate();
    await b.confirmRotate();
    expect(b.store.get()).toMatchObject({ code: 'KM7Q2XDA', error: 'common.error.generic', busy: false, confirming: false });
  });

  it('refuses to ask for a new code when there is none', async () => {
    const m = createReferralModel({ referral: fakeApi(mineOf(null)).api, share: async () => undefined });
    await m.load();
    m.askRotate();
    expect(m.store.get().confirming).toBe(false);
  });
});

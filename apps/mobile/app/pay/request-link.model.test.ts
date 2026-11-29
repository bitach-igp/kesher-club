// Request link view model (T-1109): making a link opens the share sheet with the link and the amount (never the note); a dismissed
// sheet leaves a link that can be shared again; the link carries the token after `#`; the app's deep link accepts only
// `<base>/r#<token>` and claims it, sending the member to the inbox; a dead link reads as one plain message; limits and the flag
// read as copy.
import { describe, expect, it } from 'vitest';
import type { PaymentRequest } from '../../src/api.ts';
import { COPY } from '../../src/i18n.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { createRequestLinkModel, parseRequestLinkUrl, requestLinkUrl, type RequestLinkApi, type RequestLinkItem } from './request-link.model.ts';

const BASE = 'https://app.example.test';
const TOKEN = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ';
const problem = (code: string, status: number) => Object.assign(new Error(code), { code, status });
const item = (over: Partial<RequestLinkItem> = {}): RequestLinkItem => ({ id: 'link-1', status: 'open', amount: { minor: '25000', currency: 'ILS' }, expiresAt: '2026-11-24T09:00:00Z', ...over });
const paymentRequest = { id: 'req-1', status: 'open' } as unknown as PaymentRequest;

function fake(opts: { createFails?: unknown; claimFails?: unknown; cancelFails?: unknown; shareFails?: boolean } = {}) {
  const created: { amount: unknown; note?: string }[] = [];
  const claimed: string[] = [];
  const cancelled: string[] = [];
  const shared: string[] = [];
  const links: RequestLinkItem[] = [];
  const api: RequestLinkApi = {
    async create(input) {
      if (opts.createFails) throw opts.createFails;
      created.push(input);
      const made = { ...item(), amount: input.amount, token: TOKEN };
      links.push(item({ amount: input.amount }));
      return made;
    },
    async list() {
      return { items: links };
    },
    async cancel(id) {
      if (opts.cancelFails) throw opts.cancelFails;
      cancelled.push(id);
      return item({ id, status: 'cancelled' });
    },
    async claim(token) {
      if (opts.claimFails) throw opts.claimFails;
      claimed.push(token);
      return paymentRequest;
    },
  };
  const router = memoryRouter('/pay/request-link');
  const model = createRequestLinkModel({
    links: api,
    router,
    linkBase: BASE,
    share: async (m) => {
      shared.push(m);
      if (opts.shareFails) throw new Error('dismissed');
      return { action: 'sharedAction' };
    },
  });
  return { model, created, claimed, cancelled, shared, router };
}

describe('the share link', () => {
  it('puts the token after # so no server or log receives it, and parses only that shape back', () => {
    expect(requestLinkUrl(`${BASE}/`, TOKEN)).toBe(`${BASE}/r#${TOKEN}`);
    expect(parseRequestLinkUrl(`${BASE}/r#${TOKEN}`, BASE)).toBe(TOKEN);
    expect(parseRequestLinkUrl(`${BASE}/r/#${TOKEN}`, BASE)).toBe(TOKEN);
    for (const bad of [`${BASE}/r?t=${TOKEN}`, `${BASE}/r/${TOKEN}`, `${BASE}/r?x=1#${TOKEN}`, `${BASE}/legal/terms#${TOKEN}`, `https://evil.example.test/r#${TOKEN}`, `http://app.example.test/r#${TOKEN}`, `${BASE}/r#short`, `${BASE}/r#${TOKEN}x`, `${BASE}/r`, 'not a url', '']) {
      expect(parseRequestLinkUrl(bad, BASE), bad).toBeUndefined();
    }
    expect(parseRequestLinkUrl('https://app.example.test/v1/r#' + TOKEN, 'https://app.example.test/v1')).toBe(TOKEN);
  });
});

describe('making and sharing a link', () => {
  it('makes the link and opens the share sheet with the amount and the link, never the note', async () => {
    const f = fake();
    f.model.setAmount('250');
    f.model.setNote('rent <b>share</b>');
    await f.model.create();
    expect(f.created).toEqual([{ amount: { minor: '25000', currency: 'ILS' }, note: 'rent <b>share</b>' }]);
    expect(f.shared).toEqual([`Please pay me ₪250.00. Open this link: ${BASE}/r#${TOKEN}`]);
    expect(f.shared[0]).not.toContain('rent');
    const s = f.model.store.get();
    expect(s).toMatchObject({ busy: false, amountText: '', note: '', notice: { key: 'pay.link.created' }, link: { id: 'link-1', url: `${BASE}/r#${TOKEN}` } });
    expect(s.links).toHaveLength(1);
  });

  it('keeps the link when the sheet is dismissed, and shares the same link again without making a second', async () => {
    const f = fake({ shareFails: true });
    f.model.setAmount('10');
    await f.model.create();
    expect(f.model.store.get().error).toBeUndefined();
    await f.model.shareAgain();
    expect(f.created).toHaveLength(1);
    expect(f.shared).toHaveLength(2);
    expect(f.shared[1]).toBe(f.shared[0]);
  });

  it('refuses a bad amount before asking the server, trims the note to 140, and reads limits and the flag as copy', async () => {
    const f = fake();
    f.model.setAmount('abc');
    await f.model.create();
    expect(f.model.store.get().error).toEqual({ key: 'pay.amount.invalid' });
    f.model.setAmount('0');
    await f.model.create();
    expect(f.model.store.get().error).toEqual({ key: 'pay.amount.zero' });
    expect(f.created).toEqual([]);
    f.model.setNote('x'.repeat(200));
    expect(f.model.store.get().note).toHaveLength(140);
    for (const [fail, key] of [
      [problem('RATE_LIMITED', 429), 'pay.link.tooMany'],
      [problem('FEATURE_OFF', 404), 'pay.link.unavailable'],
      [problem('PROVIDER_UNAVAILABLE', 503), 'common.error.generic'],
    ] as const) {
      const g = fake({ createFails: fail });
      g.model.setAmount('5');
      await g.model.create();
      expect(g.model.store.get().error).toEqual({ key });
      expect(g.shared).toEqual([]);
    }
  });

  it('cancels a link, clears the one just made, and says so when it is already used or expired', async () => {
    const f = fake();
    f.model.setAmount('5');
    await f.model.create();
    await f.model.cancel('link-1');
    expect(f.cancelled).toEqual(['link-1']);
    expect(f.model.store.get()).toMatchObject({ link: undefined, notice: { key: 'pay.link.cancelled' } });
    const g = fake({ cancelFails: problem('IDEMPOTENCY_CONFLICT', 409) });
    await g.model.cancel('link-1');
    expect(g.model.store.get().error).toEqual({ key: 'pay.link.gone' });
  });
});

describe('opening a request link in the app (the deep link)', () => {
  it('claims the token and goes to the inbox, where the ordinary request now is', async () => {
    const f = fake();
    expect(await f.model.claimFromUrl(`${BASE}/r#${TOKEN}`)).toBe(true);
    expect(f.claimed).toEqual([TOKEN]);
    expect(f.router.current()).toBe('/pay/inbox');
    expect(f.model.store.get().notice).toEqual({ key: 'pay.link.claimed' });
  });

  it('ignores any other URL without calling the API', async () => {
    const f = fake();
    for (const url of [`${BASE}/legal/terms`, `${BASE}/r?t=${TOKEN}`, 'kesher://pay?to=x', '']) expect(await f.model.claimFromUrl(url)).toBe(false);
    expect(f.claimed).toEqual([]);
    expect(f.router.current()).toBe('/pay/request-link');
  });

  it('reads every dead link as one message, and a member who has not verified as the way to finish', async () => {
    const dead = fake({ claimFails: problem('NOT_FOUND', 404) });
    await dead.model.claimFromUrl(`${BASE}/r#${TOKEN}`);
    expect(dead.model.store.get().error).toEqual({ key: 'pay.link.gone' });
    expect(dead.router.current()).toBe('/pay/request-link');
    const unverified = fake({ claimFails: problem('FORBIDDEN', 403) });
    await unverified.model.claimFromUrl(`${BASE}/r#${TOKEN}`);
    expect(unverified.model.store.get().error).toEqual({ key: 'pay.link.needsVerify' });
    const off = fake({ claimFails: problem('FEATURE_OFF', 404) });
    await off.model.claimFromUrl(`${BASE}/r#${TOKEN}`);
    expect(off.model.store.get().error).toEqual({ key: 'pay.link.unavailable' });
  });
});

describe('copy', () => {
  it('has English and Hebrew for every link message, with the same placeholders, and no product name', () => {
    const keys = Object.keys(COPY.en).filter((k) => k.startsWith('pay.link.')) as (keyof typeof COPY.en)[];
    expect(keys.length).toBeGreaterThanOrEqual(14);
    for (const k of keys) {
      expect(COPY.he[k], k).toBeTruthy();
      expect(COPY.en[k], k).not.toMatch(/kesher/i);
      expect(COPY.he[k], k).not.toMatch(/kesher/i);
    }
    expect(COPY.en['pay.link.shareMessage']).toContain('{url}');
    expect(COPY.he['pay.link.shareMessage']).toContain('{url}');
  });
});

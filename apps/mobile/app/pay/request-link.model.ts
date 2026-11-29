// Request link view model (T-1109, REQ-PAY-004): ask for money from someone who has not joined. The requester enters an amount
// (and an optional note), the model asks the API for a link, and hands the link to the platform share sheet (an injected
// dependency, so tests and the screen own the real one). The link's token is shown once by the API and kept only in this
// model's memory: it is never written to storage or logged. The same file holds the other end: an app opened on a request link
// (a deep link) gives the token to `claimFromUrl`, which claims it; the request then appears in the inbox as an ordinary one.
// Nothing here moves money; a request's note is the requester's own text, never put in the share message.
import { format, money, toWire, type Currency } from '@kesher/domain';
import { errorIs, type MoneyWire, type PaymentRequest } from '../../src/api.ts';
import { intlLocale, t, type CopyKey, type Locale } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
import { href, type Router } from '../../src/navigation.ts';
import { NOTE_MAX, parseAmount } from './pay.model.ts';

/** The OpenAPI RequestLink and RequestLinkCreated, as the model needs them. */
export interface RequestLinkItem {
  id: string;
  status: 'open' | 'claimed' | 'cancelled' | 'expired';
  amount: MoneyWire;
  expiresAt: string;
}
export interface RequestLinkCreated extends RequestLinkItem {
  token: string;
}

/** POST /p2p/request-links, GET, POST .../claim and POST .../{id}/cancel (the SDK client binds these; api.ts is not on this card's files, so the screen gets them from a follow-up). */
export interface RequestLinkApi {
  create(input: { amount: MoneyWire; note?: string }): Promise<RequestLinkCreated>;
  list(): Promise<{ items: readonly RequestLinkItem[] }>;
  cancel(id: string): Promise<RequestLinkItem>;
  claim(token: string): Promise<PaymentRequest>;
}

/** The platform share sheet (React Native `Share.share`). Resolves when it closes; it may be dismissed. */
export type ShareText = (message: string) => Promise<unknown>;

export interface Problem {
  key: CopyKey;
  vars?: Record<string, string | number>;
}

export interface RequestLinkState {
  currency: Currency;
  amountText: string;
  note: string;
  busy: boolean;
  /** The link just made: its shareable URL stays in memory so "share again" needs no second link. */
  link?: { id: string; url: string; amount: MoneyWire } | undefined;
  links: RequestLinkItem[];
  error?: Problem | undefined;
  notice?: Problem | undefined;
}

export interface RequestLinkDeps {
  links: RequestLinkApi;
  share: ShareText;
  router: Router;
  /** The web base the link opens on, from build config (`EXPO_PUBLIC_LEGAL_BASE_URL` today). Never a product name in code. */
  linkBase: string;
  locale?: Locale;
}

export interface RequestLinkModel {
  store: Store<RequestLinkState>;
  setAmount(v: string): void;
  setNote(v: string): void;
  setCurrency(c: Currency): void;
  /** "Share a request link": makes the link and opens the share sheet. */
  create(): Promise<void>;
  /** Opens the share sheet again on the link just made. */
  shareAgain(): Promise<void>;
  load(): Promise<void>;
  cancel(id: string): Promise<void>;
  /** The deep link: an app URL that is a request link claims it. Anything else is ignored (returns false). */
  claimFromUrl(url: string): Promise<boolean>;
}

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** The shareable URL: the token goes after `#`, which no server or log ever receives. */
export const requestLinkUrl = (base: string, token: string): string => `${base.replace(/\/+$/, '')}/r#${token}`;

/**
 * The token in a request-link URL on `base`, or undefined. Only `<base>/r#<token>` counts: a token in a query string or a path
 * (which servers log) is refused, and so is any other host or path.
 */
export function parseRequestLinkUrl(url: string, base: string): string | undefined {
  let u: URL;
  let b: URL;
  try {
    u = new URL(url);
    b = new URL(base);
  } catch {
    return undefined;
  }
  const prefix = b.pathname.replace(/\/+$/, '');
  if (u.protocol !== b.protocol || u.host !== b.host || u.pathname.replace(/\/+$/, '') !== `${prefix}/r` || u.search !== '') return undefined;
  const token = u.hash.startsWith('#') ? u.hash.slice(1) : '';
  return TOKEN.test(token) ? token : undefined;
}

export function createRequestLinkModel(deps: RequestLinkDeps): RequestLinkModel {
  const locale = deps.locale ?? 'en';
  const store = createStore<RequestLinkState>({ currency: 'ILS', amountText: '', note: '', busy: false, links: [] });
  const fail = (e: unknown): void => {
    if (errorIs(e, { code: 'RATE_LIMITED' })) return store.patch({ busy: false, error: { key: 'pay.link.tooMany' } });
    if (errorIs(e, { code: 'FEATURE_OFF' })) return store.patch({ busy: false, error: { key: 'pay.link.unavailable' } });
    store.patch({ busy: false, error: { key: 'common.error.generic' } });
  };
  const open = async (url: string, amount: MoneyWire): Promise<void> => {
    const text = format(money(BigInt(amount.minor), amount.currency), intlLocale(locale));
    // A dismissed sheet is not an error: the link exists and can be shared again.
    await deps.share(t('pay.link.shareMessage', locale, { amount: text, url })).catch(() => undefined);
  };
  const refresh = async () => {
    const { items } = await deps.links.list();
    store.patch({ links: [...items] });
  };
  return {
    store,
    setAmount: (v) => store.patch({ amountText: v, error: undefined }),
    setNote: (v) => store.patch({ note: v.slice(0, NOTE_MAX), error: undefined }),
    setCurrency: (currency) => store.patch({ currency }),
    async create() {
      const s = store.get();
      const r = parseAmount(s.amountText, s.currency);
      if ('problem' in r) return store.patch({ error: { key: r.problem } });
      store.patch({ busy: true, error: undefined, notice: undefined });
      try {
        const made = await deps.links.create({ amount: toWire(r.amount), ...(s.note.trim() ? { note: s.note.trim() } : {}) });
        const url = requestLinkUrl(deps.linkBase, made.token);
        store.patch({ busy: false, link: { id: made.id, url, amount: made.amount }, notice: { key: 'pay.link.created' }, amountText: '', note: '' });
        await open(url, made.amount);
        await refresh().catch(() => undefined);
      } catch (e) {
        fail(e);
      }
    },
    async shareAgain() {
      const link = store.get().link;
      if (link) await open(link.url, link.amount);
    },
    async load() {
      try {
        await refresh();
      } catch (e) {
        fail(e);
      }
    },
    async cancel(id) {
      store.patch({ busy: true, error: undefined, notice: undefined });
      try {
        await deps.links.cancel(id);
        store.set((s) => ({ ...s, busy: false, link: s.link?.id === id ? undefined : s.link, notice: { key: 'pay.link.cancelled' } }));
        await refresh().catch(() => undefined);
      } catch (e) {
        if (errorIs(e, { status: 409 })) return store.patch({ busy: false, error: { key: 'pay.link.gone' } });
        fail(e);
      }
    },
    async claimFromUrl(url) {
      const token = parseRequestLinkUrl(url, deps.linkBase);
      if (!token) return false;
      store.patch({ busy: true, error: undefined, notice: undefined });
      try {
        await deps.links.claim(token);
        store.patch({ busy: false, notice: { key: 'pay.link.claimed' } });
        deps.router.push(href('/pay/inbox'));
      } catch (e) {
        // One answer for a link that cannot be used, whatever the reason (the server gives none either).
        if (errorIs(e, { code: 'NOT_FOUND' })) store.patch({ busy: false, error: { key: 'pay.link.gone' } });
        else if (errorIs(e, { code: 'FORBIDDEN' })) store.patch({ busy: false, error: { key: 'pay.link.needsVerify' } });
        else fail(e);
      }
      return true;
    },
  };
}

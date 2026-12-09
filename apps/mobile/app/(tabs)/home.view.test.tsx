// @vitest-environment jsdom
// T-1260 (TST-WAL-005): the Close account row is the last row of the settings card on Home in English and Hebrew, whatever the
// status and capabilities say, and pressing it goes to the close screen.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Account, CardsApi, KycApi, StatusApi, WalletApi } from '../../src/api.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { createHomeModel } from './home.model.ts';
import { HomeView } from './home.tsx';

afterEach(cleanup);

const acc: Account = {
  id: 'a1',
  currency: 'USD',
  settled: { minor: '0', currency: 'USD' },
  holds: { minor: '0', currency: 'USD' },
  available: { minor: '0', currency: 'USD' },
};
const wallet = {
  async listAccounts() {
    return { items: [acc] };
  },
  async listTransactions() {
    return { items: [] };
  },
} as unknown as WalletApi;
const kyc = {
  async status() {
    return { status: 'approved', approvedTier: 'T2' };
  },
  async start() {
    throw new Error('not here');
  },
} as unknown as KycApi;
const cards = {
  async listCards() {
    return { items: [] };
  },
} as unknown as CardsApi;
const off = () =>
  Promise.reject(
    Object.assign(new Error('FEATURE_OFF'), {
      code: 'FEATURE_OFF',
      status: 404,
    }),
  );

async function mount(locale: Locale, opts: { statusFails?: boolean; capsOff?: boolean; perDiems?: string[]; funded?: { institutionName: string; memberName?: string }[] } = {}) {
  const router = memoryRouter();
  const status = opts.statusFails ? ({ get: () => Promise.reject(new Error('down')) } as unknown as StatusApi) : undefined;
  const model = createHomeModel({
    wallet,
    kyc,
    cards,
    ...(status ? { status } : {}),
    ...(opts.perDiems || opts.funded
      ? { perDiem: { list: async () => ({ items: (opts.perDiems ?? []).map((n, i) => ({ enrolmentId: `e${i}`, institutionId: `i${i}`, institutionName: n, hasCard: false })) }), funded: async () => ({ items: (opts.funded ?? []).map((f, i) => ({ enrolmentId: `f${i}`, ...f })) }) } }
      : {}),
    ...(opts.capsOff ? { capabilities: off as never } : {}),
    router,
    now: () => new Date('2026-11-10T09:00:00Z'),
    locale,
  });
  render(
    <RouterProvider value={router}>
      <LocaleProvider value={locale}>
        <HomeView model={model} />
      </LocaleProvider>
    </RouterProvider>,
  );
  await act(async () => undefined);
  return router;
}

const rows = () => Array.from(screen.getByTestId('home-settings').querySelectorAll('[data-testid^="home-"]')).map((e) => e.getAttribute('data-testid'));

describe('Home settings card: Close account (T-1260)', () => {
  for (const locale of ['en', 'he'] as const) {
    for (const [name, opts] of [
      ['status unknown', {}],
      ['a failed status read', { statusFails: true }],
      ['every capability off', { capsOff: true }],
    ] as const) {
      it(`${locale}, ${name}: the row is there, last, with its copy`, async () => {
        await mount(locale, opts);
        const row = screen.getByTestId('home-close');
        expect(row.textContent).toContain(COPY[locale]['close.entry']);
        expect(row.textContent).toContain(COPY[locale]['close.entry.hint']);
        const ids = rows();
        expect(ids[ids.length - 1]).toBe('home-close');
        expect(ids.indexOf('home-legal')).toBeLessThan(ids.indexOf('home-close'));
      });
    }
  }

  it('pressing it goes to the close screen', async () => {
    const router = await mount('en');
    fireEvent.click(screen.getByTestId('home-close'));
    expect(router.current()).toBe('/settings/close');
  });

  it('English and Hebrew copy carry no product name', () => {
    for (const l of ['en', 'he'] as const) {
      for (const k of ['close.entry', 'close.entry.hint'] as const) expect(COPY[l][k]).not.toMatch(/zuz|זוז/i);
    }
  });
});

describe('Home per-diem rows (T-1358, TST-WAL-013)', () => {
  for (const locale of ['en', 'he'] as const) {
    it(`${locale}: one row per per-diem with the institution's name and no raw key; the first opens its screen`, async () => {
      const router = await mount(locale, { perDiems: ['Beit Midrash Alef', 'Beit Midrash Bet'] });
      const card = screen.getByTestId('home-per-diem');
      expect(card.textContent).toContain('Beit Midrash Alef');
      expect(card.textContent).toContain('Beit Midrash Bet');
      expect(card.textContent).not.toContain('perDiem.');
      expect(card.textContent).not.toContain('{institution}');
      expect(screen.getByTestId('home-per-diem-1')).toBeTruthy();
      fireEvent.click(screen.getByTestId('home-per-diem-0'));
      expect(router.current()).toBe('/per-diem?enrolment=e0');
      cleanup();
    });
  }
  it('an empty list shows no per-diem card and Close account stays last in settings', async () => {
    await mount('en', { perDiems: [] });
    expect(screen.queryByTestId('home-per-diem')).toBeNull();
    const ids = rows();
    expect(ids[ids.length - 1]).toBe('home-close');
  });
});

describe('Home funded per-diem rows (T-1361, TST-WAL-014)', () => {
  for (const locale of ['en', 'he'] as const) {
    it(`${locale}: a row with the display name and institution, the no-name copy without one, and the row opens the funder screen`, async () => {
      const router = await mount(locale, { funded: [{ institutionName: 'Beit Midrash Alef', memberName: 'Dan Cohen' }, { institutionName: 'Beit Midrash Bet' }] });
      const card = screen.getByTestId('home-funded-per-diem');
      expect(screen.getByTestId('home-funded-per-diem-0').textContent).toContain('Dan Cohen');
      expect(screen.getByTestId('home-funded-per-diem-0').textContent).toContain('Beit Midrash Alef');
      expect(screen.getByTestId('home-funded-per-diem-1').textContent).toContain('Beit Midrash Bet');
      expect(screen.getByTestId('home-funded-per-diem-1').textContent).not.toContain('undefined');
      expect(card.textContent).not.toContain('perDiem.');
      expect(card.textContent).not.toContain('{');
      fireEvent.click(screen.getByTestId('home-funded-per-diem-0'));
      expect(router.current()).toBe('/per-diem?enrolment=f0&as=funder');
      cleanup();
    });
  }
  it('an empty list shows no funded card and Close account stays last in settings', async () => {
    await mount('en', { funded: [] });
    expect(screen.queryByTestId('home-funded-per-diem')).toBeNull();
    const ids = rows();
    expect(ids[ids.length - 1]).toBe('home-close');
  });
});

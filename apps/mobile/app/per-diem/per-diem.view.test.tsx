// @vitest-environment jsdom
// T-1357 TST-WAL-013: the per-diem screen over the T-1356 model and a fake PerDiemApi, in English and Hebrew.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PerDiemApi, PerDiemCard, PerDiemReport } from '../../src/api.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { createPerDiemModel } from './per-diem.model.ts';
import { PerDiemView } from './index.tsx';

afterEach(cleanup);
const NOW = new Date('2026-12-09T10:00:00Z');
const problem = (code: string, status: number) => Object.assign(new Error(code), { code, status });

const report = (currency: 'USD' | 'ILS', memo?: string): PerDiemReport => ({
  month: '2026-12',
  account: { status: 'open', balance: { minor: '4250', currency }, available: { minor: '4000', currency } },
  totals: { in: { minor: '10000', currency }, out: { minor: '5750', currency }, count: 2 },
  rows: [
    { kind: 'debit', amount: { minor: '300', currency }, postedAt: '2026-12-08T09:00:00Z', ...(memo ? { memo } : {}) },
    { kind: 'credit', amount: { minor: '10000', currency }, postedAt: '2026-12-02T09:00:00Z' },
  ],
});

function mount(locale: Locale, opts: { currency?: 'USD' | 'ILS'; memo?: string; reportErr?: Error; items?: 'none'; funder?: { memberName?: string } } = {}) {
  const calls: string[] = [];
  let card: PerDiemCard['status'] = 'active';
  const api: PerDiemApi = {
    async list() {
      return { items: opts.items === 'none' ? [] : [{ enrolmentId: 'e1', institutionId: 'i1', institutionName: 'Yeshiva', hasCard: true }] };
    },
    async card() {
      return { status: card };
    },
    async report(_id, month) {
      calls.push(`report:${month}`);
      if (opts.reportErr) throw opts.reportErr;
      return { ...report(opts.currency ?? 'USD', opts.memo), month };
    },
    async funded() {
      return { items: opts.funder ? [{ enrolmentId: 'e1', institutionName: 'Yeshiva', ...(opts.funder.memberName ? { memberName: opts.funder.memberName } : {}) }] : [] };
    },
    async setCardStatus(_id, status) {
      calls.push(`set:${status}`);
      card = status;
      return { status };
    },
  };
  const router = memoryRouter('/per-diem?enrolment=e1');
  const model = createPerDiemModel({ perDiem: api, router, now: () => NOW, newKey: () => 'key-0123456789', enrolmentId: 'e1', ...(opts.funder ? { viewer: 'funder' as const } : {}) });
  render(
    <LocaleProvider value={locale}>
      <RouterProvider value={router}>
        <PerDiemView model={model} {...(opts.funder ? { viewer: 'funder' as const } : {})} />
      </RouterProvider>
    </LocaleProvider>,
  );
  return { calls, router };
}
const settle = () => act(async () => undefined);

describe('PerDiemView', () => {
  it('English: balance, available, rows in order with signs, Freeze then Unfreeze', async () => {
    const { calls } = mount('en');
    await settle();
    expect(screen.getByText('$42.50')).toBeTruthy();
    expect(screen.getByTestId('per-diem-available').textContent).toContain('$40.00');
    expect(screen.getByText('-$3.00')).toBeTruthy();
    expect(screen.getByText('+$100.00')).toBeTruthy();
    const rows = [0, 1].map((i) => screen.getByTestId(`per-diem-row-${i}`).textContent ?? '');
    expect(rows[0]).toContain('-$3.00');
    expect(rows[1]).toContain('+$100.00');
    expect(screen.queryByTestId('per-diem-frozen')).toBeNull();
    fireEvent.click(screen.getByTestId('per-diem-freeze'));
    await settle();
    expect(calls).toContain('set:frozen');
    expect(screen.getByTestId('per-diem-frozen')).toBeTruthy();
    expect(screen.queryByTestId('per-diem-freeze')).toBeNull();
    expect(screen.getByTestId('per-diem-unfreeze')).toBeTruthy();
  });

  it('Hebrew: Hebrew copy and an ILS amount with its trailing sign', async () => {
    mount('he', { currency: 'ILS' });
    await settle();
    expect(screen.getByText(COPY.he['perDiem.card.title'])).toBeTruthy();
    expect(screen.getByText('42.50 ₪')).toBeTruthy();
    expect(screen.getByTestId('per-diem-available').textContent).toContain('40.00 ₪');
    expect(document.body.textContent).not.toMatch(/\bperDiem\.|\bcard\.freeze\b/);
  });

  it('shows a memo as literal text and renders no link', async () => {
    mount('en', { memo: '<b>x</b> https://evil.example' });
    await settle();
    expect(screen.getByText('<b>x</b> https://evil.example')).toBeTruthy();
    expect(document.querySelector('a')).toBeNull();
    expect(document.querySelector('b')).toBeNull();
  });

  it('unavailable: no amount on the screen, Retry reads the report again', async () => {
    const { calls } = mount('en', { reportErr: problem('PROVIDER_UNAVAILABLE', 503) });
    await settle();
    expect(screen.getByText(COPY.en['perDiem.unavailable'])).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/[$₪]\s?\d|\d\s?[$₪]/);
    const before = calls.length;
    fireEvent.click(screen.getByTestId('per-diem-retry'));
    await settle();
    expect(calls.length).toBe(before + 1);
  });

  it('off: the empty state and a button that replaces to Home', async () => {
    const { router } = mount('en', { reportErr: problem('FEATURE_OFF', 404) });
    await settle();
    expect(screen.getByText(COPY.en['perDiem.off'])).toBeTruthy();
    fireEvent.click(screen.getByTestId('per-diem-home'));
    expect(router.current()).toBe('/(tabs)/home');
  });

  it('missing enrolment shows the same plain state', async () => {
    mount('en', { items: 'none' });
    await settle();
    expect(screen.getByText(COPY.en['perDiem.off'])).toBeTruthy();
  });

  it('Next is disabled at the current month and Previous asks for the month before', async () => {
    const { calls } = mount('en');
    await settle();
    expect((screen.getByTestId('per-diem-next') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('per-diem-prev'));
    await settle();
    expect(calls).toContain('report:2026-11');
  });
});

describe('PerDiemView as funder (T-1361, TST-WAL-014)', () => {
  for (const locale of ['en', 'he'] as const) {
    it(`${locale}: balance, privacy note and signed rows; no memo, card section or Freeze button`, async () => {
      mount(locale, { currency: 'USD', memo: 'SECRET-MERCHANT', funder: { memberName: 'Dan Cohen' } });
      await settle();
      expect(screen.getByTestId('per-diem-balance').textContent).toContain('42.50');
      expect(screen.getByTestId('per-diem-funder-note').textContent).toBe(COPY[locale]['perDiem.funded.note']);
      expect(screen.getByTestId('screen-per-diem').textContent).toContain('Dan Cohen');
      expect(screen.getByTestId('per-diem-row-0').textContent).toContain('-');
      expect(screen.getByTestId('per-diem-row-0').textContent).toContain('3.00');
      expect(screen.getByTestId('per-diem-row-1').textContent).toContain('+');
      expect(screen.getByTestId('per-diem-row-1').textContent).toContain('100.00');
      expect(document.body.textContent).not.toContain('SECRET-MERCHANT');
      expect(screen.queryByTestId('per-diem-freeze')).toBeNull();
      expect(screen.queryByTestId('per-diem-unfreeze')).toBeNull();
      expect(screen.queryByText(COPY[locale]['perDiem.card.title'])).toBeNull();
      expect(screen.queryByText(COPY[locale]['perDiem.card.none'])).toBeNull();
      expect(screen.queryByTestId('per-diem-stepup')).toBeNull();
      cleanup();
    });
  }
  it('without a name the title uses the no-name copy', async () => {
    mount('en', { funder: {} });
    await settle();
    expect(screen.getByTestId('screen-per-diem').textContent).toContain(COPY.en['perDiem.funded.titleNoName']);
  });
});

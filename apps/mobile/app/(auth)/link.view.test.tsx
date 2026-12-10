// @vitest-environment jsdom
// T-1373 TST-WAL-015, TST-INS-030 at the screen, in English and Hebrew: both sentences render as text (a name with markup shows
// literally), Accept calls accept once, and no amount, account or card text appears.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { FundingLinkApi } from '../../src/api.ts';
import { COPY, LocaleProvider, t, type Locale } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { createLinkModel } from './link.model.ts';
import { LinkView } from './link.tsx';

afterEach(cleanup);
type Preview = Awaited<ReturnType<FundingLinkApi['preview']>>;
const settle = () => act(async () => undefined);

function mount(locale: Locale, preview: Preview, opts: { acceptFails?: Error } = {}) {
  const calls: string[] = [];
  const api: Pick<FundingLinkApi, 'preview' | 'accept'> = {
    async preview() {
      return preview;
    },
    async accept(_t, key) {
      calls.push(`accept:${key}`);
      if (opts.acceptFails) throw opts.acceptFails;
      return {} as Awaited<ReturnType<FundingLinkApi['accept']>>;
    },
  };
  const router = memoryRouter('/(auth)/link');
  const model = createLinkModel({ api, router, token: 'tok-1234567890abcdef', signedIn: () => true, newKey: () => 'key-0123456789' });
  render(
    <LocaleProvider value={locale}>
      <RouterProvider value={router}>
        <LinkView model={model} />
      </RouterProvider>
    </LocaleProvider>,
  );
  return { calls, router };
}
const from = (over: Partial<Preview>): Preview => ({ kind: 'from_funder', status: 'open', expiresAt: '2026-12-20T00:00:00Z', ...over });

describe('LinkView', () => {
  for (const locale of ['en', 'he'] as const) {
    it(`${locale}: a funder's link renders its sentence as text, with a markup name shown literally, and Accept is one call`, async () => {
      const { calls, router } = mount(locale, from({ funderName: '<b>Ben</b>' }));
      await settle();
      expect(screen.getByTestId('link-sentence').textContent).toBe(t('link.fromFunder', locale, { funder: '<b>Ben</b>' }));
      expect(document.querySelector('b')).toBeNull();
      fireEvent.click(screen.getByTestId('link-accept'));
      await settle();
      expect(calls).toEqual(['accept:key-0123456789']);
      expect(router.current()).toBe('/settings/funding-links');
    });

    it(`${locale}: an institution's link renders the member and institution names`, async () => {
      mount(locale, from({ kind: 'from_institution', institutionName: 'Yeshiva <i>Or</i>', memberName: 'Dana E.' }));
      await settle();
      expect(screen.getByTestId('link-sentence').textContent).toBe(t('link.fromInstitution', locale, { member: 'Dana E.', institution: 'Yeshiva <i>Or</i>' }));
      expect(document.querySelector('i')).toBeNull();
    });

    it(`${locale}: no amount, account or card text appears, and no copy key leaks`, async () => {
      mount(locale, from({ funderName: 'Ben E.' }));
      await settle();
      expect(document.body.textContent).not.toMatch(/[$₪€]\s?\d|\d\s?[$₪€]/);
      expect(document.body.textContent).not.toMatch(/\blink\.[a-z]/);
    });
  }

  for (const locale of ['en', 'he'] as const) {
    for (const kind of ['from_funder', 'from_institution'] as const) {
      it(`${locale}: own after a ${kind} preview shows its own line`, async () => {
        mount(locale, from({ kind, funderName: 'Ben', institutionName: 'Yeshiva', memberName: 'Dana' }), { acceptFails: Object.assign(new Error('x'), { code: 'VALIDATION_FAILED', status: 422 }) });
        await settle();
        fireEvent.click(screen.getByTestId('link-accept'));
        await settle();
        const key = kind === 'from_funder' ? 'link.own.funder' : 'link.own.institution';
        expect(screen.getByTestId('screen-link-own').textContent).toContain(COPY[locale][key]);
        expect(document.body.textContent).not.toMatch(/\blink\.[a-z]/);
      });
    }

    for (const funderName of [undefined, '', '   ']) {
      it(`${locale}: a funder's link with ${JSON.stringify(funderName)} as a name starts with the neutral Someone`, async () => {
        mount(locale, from(funderName === undefined ? {} : { funderName }));
        await settle();
        const text = screen.getByTestId('link-sentence').textContent ?? '';
        expect(text).toBe(t('link.fromFunder', locale, { funder: COPY[locale]['link.someone'] }));
        expect(text.startsWith(' ')).toBe(false);
      });
    }
  }

  it('a link needing verification shows the verify sentence and a button to /kyc, and no Accept', async () => {
    const { router } = mount('en', from({ kind: 'from_institution', institutionName: 'Yeshiva', memberName: 'Dana E.', needsVerification: true }));
    await settle();
    expect(screen.getByText(COPY.en['link.verify'])).toBeTruthy();
    expect(screen.queryByTestId('link-accept')).toBeNull();
    fireEvent.click(screen.getByTestId('link-verify'));
    expect(router.current()).toBe('/kyc');
  });
});

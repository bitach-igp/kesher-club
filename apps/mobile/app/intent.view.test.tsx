// @vitest-environment jsdom
// T-1113 view checks through react-native-web: the choices render in English and Hebrew, a choice and Skip route, an error still
// offers Skip, and the new files obey the source rules of rtl.test.tsx (start/end edges, font scaling on, no fixed sizes).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ServiceStatus, StatusApi } from '../src/api.ts';
import { COPY, LocaleProvider, type Locale } from '../src/i18n.ts';
import { memoryRouter } from '../src/navigation.ts';
import { createIntentGate, createIntentModel } from './intent.model.ts';
import { IntentView } from './intent.tsx';

afterEach(cleanup);
const ok = { capabilities: { wallet: 'ok', p2p: 'ok', fx: 'off', card: 'ok' } } as ServiceStatus;

function mount(locale: Locale, status: StatusApi) {
  const router = memoryRouter('/intent');
  const model = createIntentModel({ status, gate: createIntentGate({ accountId: `view-${locale}` }), router, requestLink: false });
  render(
    <LocaleProvider value={locale}>
      <IntentView model={model} />
    </LocaleProvider>,
  );
  return { router };
}

describe('IntentView', () => {
  it('shows the allowed choices (convert is off here), routes a tap and Skip', async () => {
    const { router } = mount('en', { get: async () => ok });
    await act(async () => undefined);
    expect(screen.getByText('What do you want to do today?')).toBeTruthy();
    expect(screen.getByTestId('intent-send')).toBeTruthy();
    expect(screen.getByTestId('intent-receive')).toBeTruthy();
    expect(screen.getByTestId('intent-add')).toBeTruthy();
    expect(screen.queryByTestId('intent-convert')).toBeNull();
    fireEvent.click(screen.getByTestId('intent-send'));
    expect(router.current()).toBe('/pay/recipient');
    fireEvent.click(screen.getByTestId('intent-skip'));
    expect(router.current()).toBe('/(tabs)/home');
  });

  it('renders Hebrew copy', async () => {
    mount('he', { get: async () => ok });
    await act(async () => undefined);
    expect(screen.getByText(COPY.he['intent.title'])).toBeTruthy();
    expect(screen.getByText(COPY.he['intent.skip'])).toBeTruthy();
  });

  it('a failed status shows a notice and keeps Skip', async () => {
    const { router } = mount('en', { get: async () => Promise.reject(new Error('offline')) });
    await act(async () => undefined);
    expect(screen.getByTestId('intent-error')).toBeTruthy();
    fireEvent.click(screen.getByTestId('intent-skip'));
    expect(router.current()).toBe('/(tabs)/home');
  });

  it('the new screen files use start/end edges, scaling text and no fixed sizes', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    for (const f of ['intent.tsx']) {
      const text = fs.readFileSync(path.join(here, f), 'utf8');
      expect(text, f).not.toMatch(/\b(margin|padding|border)(Left|Right)\w*\b|[{,\s](left|right)\s*:|['"](left|right)['"]|row-reverse/);
      expect(text, f).not.toMatch(/(?<![A-Za-z])(height|width):\s*\d|numberOfLines|adjustsFontSizeToFit|allowFontScaling=\{false\}/);
      expect(text, f).not.toMatch(/<(Text|TextInput)\b/);
    }
  });
});

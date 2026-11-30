// @vitest-environment jsdom
// T-1105 review round 1: the confirm sheet shows the context problem next to the field the API named, the statement's included.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PayApi } from '../../src/api.ts';
import { LocaleProvider } from '../../src/i18n.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { ConfirmView } from './confirm.tsx';
import { createPayModel } from './pay.model.ts';

afterEach(cleanup);
const BOB = '22222222-2222-7222-8222-222222222222';

function mount(field: string) {
  const unused = async () => {
    throw new Error('not used');
  };
  const api: PayApi = {
    listAccounts: async () => ({ items: [{ id: 'a', currency: 'ILS', settled: { minor: '20000', currency: 'ILS' }, holds: { minor: '0', currency: 'ILS' }, available: { minor: '20000', currency: 'ILS' } }] }),
    listRequests: async () => ({ items: [] }),
    resolveRecipient: async () => ({ partyId: BOB, canReceive: true }),
    preview: async (i) => ({ amount: i.amount, received: i.amount }),
    send: async () => {
      throw Object.assign(new Error('VALIDATION_FAILED'), { code: 'VALIDATION_FAILED', status: 422, problem: { field } });
    },
    cancelTransfer: unused,
    createRequest: unused,
    createSplit: unused,
    payRequest: unused,
    declineRequest: unused,
  };
  const model = createPayModel({ pay: api, router: memoryRouter('/pay'), newKey: () => 'k-1', now: () => new Date(), me: '11111111-1111-7111-8111-111111111111', capabilities: async () => ({ features: { 'phase1.recipientContext': true } }) }, { recipient: BOB, amountText: '50', currency: 'ILS' });
  render(
    <LocaleProvider value="en">
      <ConfirmView model={model} />
    </LocaleProvider>,
  );
}

describe('ConfirmView context step', () => {
  it('shows the statement problem under the statement field when the API names it', async () => {
    mount('recipientContext.israelConnection');
    await act(async () => undefined);
    fireEvent.click(screen.getByTestId('context-category-other'));
    await act(async () => void fireEvent.click(screen.getByTestId('confirm-send')));
    expect(screen.getByText('Use up to 280 characters on one line.')).toBeTruthy();
    expect(screen.queryByText('Choose one.')).toBeNull();
  });

  it('shows the category problem when the API says a context is required', async () => {
    mount('recipientContext');
    await act(async () => undefined);
    await act(async () => void fireEvent.click(screen.getByTestId('confirm-send')));
    expect(screen.getByText('Choose one.')).toBeTruthy();
  });
});

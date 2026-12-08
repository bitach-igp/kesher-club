// @vitest-environment jsdom
// T-1274 (REQ-ESIM-001): the eSIM plans empty state offers Try again, as the error state does. Pressing it reloads the catalogue.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type * as ReactNative from 'react-native';
import type { CatalogueItem, ClubApi, EsimUsageApi } from '../../src/api.ts';
import { fakeDevice } from '../../src/device.ts';
import { recordingOpener } from '../../src/linking.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { createEsimModel } from './esim.model.ts';
import { EsimPlansView } from './esim.tsx';

vi.mock('react-native', async (orig) => ({ ...(await orig<typeof ReactNative>()), useColorScheme: () => 'light' }));

afterEach(cleanup);

const plan: CatalogueItem = { sku: 'esim-il-5gb-30d', kind: 'esim', title: 'Israel 5 GB / 30 days', price: { minor: '1500', currency: 'USD' } };

/** A catalogue that answers each call from `script` in turn: a list of items, or 'down' for an outage. */
function setup(script: Array<CatalogueItem[] | 'down'>) {
  let calls = 0;
  const club = {
    async listCatalogue() {
      const next = script[Math.min(calls, script.length - 1)];
      calls += 1;
      if (next === 'down') throw Object.assign(new Error('down'), { code: 'PROVIDER_UNAVAILABLE', status: 503 });
      return { items: next ?? [] };
    },
    async getCapabilities() {
      return { features: { 'esim.airalo': true }, entitlements: {} };
    },
  } as unknown as ClubApi;
  const esim: EsimUsageApi = { getUsage: async (iccid) => ({ iccid, usedMb: 0, totalMb: 1, expiresAt: '2026-12-31T00:00:00Z' }) };
  const model = createEsimModel({ club, esim, device: fakeDevice(), opener: recordingOpener(), router: memoryRouter('/club/esim'), now: () => new Date('2026-12-08T09:00:00Z'), newKey: () => 'key-1' });
  render(<EsimPlansView model={model} />);
  return { calls: () => calls };
}

describe('eSIM plans retry (T-1274)', () => {
  it('the empty state offers Try again, which asks the catalogue again and shows the plan it answers', async () => {
    const { calls } = setup([[], [plan]]);
    const retry = await screen.findByTestId('esim-empty-retry');
    expect(retry.textContent).toContain('Try again');
    expect(calls()).toBe(1);
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByTestId(`plan-${plan.sku}`)).toBeTruthy());
    expect(calls()).toBe(2);
    expect(screen.queryByTestId('esim-empty-retry')).toBeNull();
  });

  it('the error state still retries', async () => {
    const { calls } = setup(['down', [plan]]);
    const retry = await screen.findByText('Try again');
    expect(screen.queryByTestId('esim-empty-retry')).toBeNull();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByTestId(`plan-${plan.sku}`)).toBeTruthy());
    expect(calls()).toBe(2);
  });
});

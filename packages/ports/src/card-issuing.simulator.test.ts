import { describe, expect, it } from 'vitest';
import { cardIssuingContract } from './card-issuing.contract.ts';
import { CardIssuingSimulator } from './card-issuing.simulator.ts';

cardIssuingContract('simulator', () => new CardIssuingSimulator(), {
  kycSessionId: 'kyc_000001',
  outageKycSessionId: 'kyc_outage',
  jitRequest: async (port, cardId, amountMinor, extra) =>
    (port as CardIssuingSimulator).authorize(cardId, {
      amount: { minor: amountMinor, currency: 'USD' },
      merchant: { name: 'Cofix', mcc: '5814', country: 'IL' },
      channel: 'pos',
      ...extra,
    }),
});

describe('CardIssuingSimulator shipToCountries option', () => {
  it('declares nothing by default and a US-only issuer refuses an IL physical card at issue', async () => {
    expect(new CardIssuingSimulator().shipToCountries).toBeUndefined();
    const sim = new CardIssuingSimulator(undefined, { shipToCountries: ['US'] });
    expect(sim.shipToCountries).toEqual(['US']);
    const { cardholderId } = await sim.createCardholder({ partyId: 'p', kycSessionId: 'kyc_ok' }, 'ch-x');
    const controls = { blockedMccs: [], atm: false, online: true, agentPurchases: 'off' as const };
    await expect(sim.issueCard({ cardholderId, type: 'physical', controls, shipTo: { country: 'IL' } }, 'c-il')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(sim.issueCard({ cardholderId, type: 'physical', controls, shipTo: { country: 'US' } }, 'c-us')).resolves.toMatchObject({ type: 'physical' });
  });
});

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

describe('CardIssuingSimulator dispute() (T-0686)', () => {
  it('signs a dispute event body for opened, won and lost, with an amount on the wire', () => {
    const sim = new CardIssuingSimulator();
    const amount = { minor: 2_500n, currency: 'ILS' as const };
    for (const kind of ['opened', 'won', 'lost'] as const) {
      const s = sim.dispute(kind, { disputeId: 'dp_1', authId: 'auth_1', amount });
      expect(s.headers['x-sim-signature']).toBe('sim');
      expect(JSON.parse(s.rawBody)).toEqual({ eventId: `dsp_dp_1_${kind}`, type: `dispute.${kind}`, disputeId: 'dp_1', authId: 'auth_1', amount: { minor: '2500', currency: 'ILS' } });
    }
    expect(JSON.parse(sim.dispute('opened', { disputeId: 'dp_1', authId: 'auth_1', amount, eventId: 'evt_x' }).rawBody).eventId).toBe('evt_x');
  });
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

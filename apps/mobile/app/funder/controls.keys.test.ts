// T-1365 TST-CRD-005 the funder's controls drop every pending idempotency key on any success: a key that timed out but
// landed is never replayed after a later change, so a stale freeze key cannot answer `frozen` over a live card.
import { describe, expect, it } from 'vitest';
import type { Card, CardControlsPatch, CardsApi } from '../../src/api.ts';
import { createControlsModel } from './controls.model.ts';

const CARD = {
  id: 'c1',
  type: 'virtual',
  status: 'active',
  last4: '4242',
  controls: { atm: true, online: true, blockedMccs: [], agentPurchases: { mode: 'off' } },
  lockedByFunder: [],
  tokens: [],
} as unknown as Card;

/** A card API that, like the issuer, answers a key it has seen with its first answer and applies nothing again. */
function setup() {
  let card: Card = structuredClone(CARD);
  const answers = new Map<string, Card>();
  const keys: string[] = [];
  let down = false;
  const once = (key: string, apply: () => Card): Card => {
    keys.push(key);
    const seen = answers.get(key);
    const answer = seen ?? apply();
    answers.set(key, answer);
    if (down) throw new Error('network');
    return answer;
  };
  const cards: Pick<CardsApi, 'getCard' | 'updateControls' | 'setStatus'> = {
    getCard: async () => card,
    async setStatus(_id, status, key) {
      return once(key, () => (card = { ...card, status } as Card));
    },
    async updateControls(_id, patch: CardControlsPatch, key) {
      return once(key, () => {
        const { release: _release, ...set } = patch;
        return (card = { ...card, controls: { ...card.controls, ...set } as Card['controls'] });
      });
    },
  };
  let n = 0;
  const model = createControlsModel({ cards, newKey: () => `key-${++n}-0000` }, 'c1');
  return { model, keys, status: () => card.status, online: () => card.controls.online, setDown: (v: boolean) => (down = v) };
}

describe('TST-CRD-005 pending keys (T-1365)', () => {
  it('a freeze that timed out but landed does not replay over a later freeze once an unfreeze succeeded', async () => {
    const t = setup();
    await t.model.load();
    t.setDown(true);
    await t.model.freeze();
    t.setDown(false);
    expect(t.status()).toBe('frozen');
    await t.model.unfreeze();
    expect(t.status()).toBe('active');
    await t.model.freeze();
    const [k1, k2, k3] = t.keys;
    expect(k3).not.toBe(k1);
    expect(k3).not.toBe(k2);
    expect(t.status()).toBe('frozen');
    expect(t.model.store.get().card?.status).toBe('frozen');
  });

  it('a retry of a failed change sends the same key; after success the opposite toggle and a repeat of the first take new keys', async () => {
    const t = setup();
    await t.model.load();
    t.setDown(true);
    await t.model.setToggle('online', false);
    t.setDown(false);
    await t.model.setToggle('online', false);
    expect(t.keys[1]).toBe(t.keys[0]);
    await t.model.setToggle('online', true);
    expect(t.keys[2]).not.toBe(t.keys[0]);
    await t.model.setToggle('online', false);
    expect(t.keys[3]).not.toBe(t.keys[0]);
    expect(t.keys[3]).not.toBe(t.keys[2]);
    expect(t.online()).toBe(false);
  });
});

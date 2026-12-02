import { describe, expect, it } from 'vitest';
import { ERROR_CODES } from '@kesher/domain';
import { CardIssuingSimulator } from './card-issuing.simulator.ts';
import { FundingAccountSimulator } from './funding-account.simulator.ts';
import { isFundingAccountPort } from './funding-account.ts';
import { isMemberSubAccountPort } from './member-sub-account.ts';
import { isMirrorPort } from './mirror.ts';
import { MemberAccountSimulator } from './member-account.simulator.ts';
import { isMemberAccountPort } from './member-account.ts';
import { cardTransition, isMemberCardPort, MemberCardError, MEMBER_CARD_DOMAIN_CODE, type MemberCardErrorCode } from './member-card.ts';
import { memberCardContract } from './member-card.contract.ts';
import { MemberCardSimulator } from './member-card.simulator.ts';

const sim = (p: unknown) => p as MemberCardSimulator;

memberCardContract('simulator', () => new MemberCardSimulator(), {
  controls: {
    addCard: (p, status) => sim(p).addCard('chapter-one', status),
    setStatus: (p, ref, status) => sim(p).setStatus(ref, status),
    outage: (p, ref) => sim(p).outage(ref),
    loseAnswer: (p, ref) => sim(p).loseAnswer(ref),
    applied: (p, ref) => sim(p).applied(ref),
  },
});

describe('MemberCardSimulator refs, guard, mapping and controls (T-1165, TST-CRD-003)', () => {
  it('makes self-describing refs k:<chapter>:<card>, unique across chapters', () => {
    const s = new MemberCardSimulator();
    const a = s.addCard('ch-1');
    const b = s.addCard('ch-2');
    expect(a).toMatch(/^k:ch-1:[\w-]+$/);
    expect(b).toMatch(/^k:ch-2:[\w-]+$/);
    expect(a.split(':')[2]).not.toBe(b.split(':')[2]);
  });

  it('refuses a misuse of the controls: a bad chapter, an unknown or malformed card', () => {
    const s = new MemberCardSimulator();
    expect(() => s.addCard('')).toThrow(MemberCardError);
    expect(() => s.addCard('a:b')).toThrow(MemberCardError);
    for (const ref of ['k:ch-1:nope', 'x', 'h:ch-1']) {
      expect(() => s.setStatus(ref, 'frozen')).toThrow(MemberCardError);
      expect(() => s.outage(ref)).toThrow(MemberCardError);
      expect(() => s.loseAnswer(ref)).toThrow(MemberCardError);
      expect(() => s.applied(ref)).toThrow(MemberCardError);
    }
  });

  it('fires an outage or a lost answer once, and only for an action that would change the card', async () => {
    const s = new MemberCardSimulator();
    const card = s.addCard('ch-1', 'frozen');
    s.outage(card);
    // a no-op never reaches the vendor, so the fixture stays armed
    expect(await s.freezeCard(card, 'noop-key-0001')).toEqual({ status: 'frozen' });
    await expect(s.unfreezeCard(card, 'noop-key-0002')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await s.unfreezeCard(card, 'noop-key-0002')).toEqual({ status: 'active' });
    expect(s.applied(card)).toBe(1);
  });

  it('is found by the method-exists guard; no other port and no retired guard matches it', () => {
    const s = new MemberCardSimulator();
    expect(isMemberCardPort(s)).toBe(true);
    for (const other of [new MemberAccountSimulator(), new FundingAccountSimulator(), new CardIssuingSimulator()]) expect(isMemberCardPort(other)).toBe(false);
    expect(isMemberCardPort({ freezeCard: () => undefined, unfreezeCard: () => undefined })).toBe(false);
    expect(isMemberCardPort(null)).toBe(false);
    // ADR-019's retired guards (T-1149) must not match it, and it matches none of them by accident
    expect([isFundingAccountPort(s), isMemberSubAccountPort(s), isMirrorPort(s), isMemberAccountPort(s)]).toEqual([false, false, false, false]);
  });

  it('records the domain mapping with NO new code: every value is already in the closed set, with the statuses the card names', () => {
    const codes: MemberCardErrorCode[] = ['VALIDATION_FAILED', 'UNKNOWN_CARD', 'ILLEGAL_TRANSITION', 'IDEMPOTENCY_CONFLICT', 'PROVIDER_UNAVAILABLE'];
    expect(Object.keys(MEMBER_CARD_DOMAIN_CODE).sort()).toEqual([...codes].sort());
    for (const code of codes) expect(ERROR_CODES).toHaveProperty(MEMBER_CARD_DOMAIN_CODE[code]);
    expect(MEMBER_CARD_DOMAIN_CODE.UNKNOWN_CARD).toBe('NOT_FOUND');
    expect(MEMBER_CARD_DOMAIN_CODE.ILLEGAL_TRANSITION).toBe('IDEMPOTENCY_CONFLICT');
    expect(MEMBER_CARD_DOMAIN_CODE.IDEMPOTENCY_CONFLICT).toBe('IDEMPOTENCY_CONFLICT');
    expect(ERROR_CODES[MEMBER_CARD_DOMAIN_CODE.ILLEGAL_TRANSITION]).toBe(409);
    expect(ERROR_CODES[MEMBER_CARD_DOMAIN_CODE.UNKNOWN_CARD]).toBe(404);
    expect(ERROR_CODES[MEMBER_CARD_DOMAIN_CODE.PROVIDER_UNAVAILABLE]).toBe(503);
  });

  it('keeps the shared transition table: an end is only ever repeated, never changed into another', () => {
    expect(cardTransition('closed', 'unfreeze')).toBeUndefined();
    expect(cardTransition('lost', 'close')).toBeUndefined();
    expect(cardTransition('stolen', 'lost')).toBeUndefined();
    expect(cardTransition('closed', 'close')).toBe('closed');
    expect(cardTransition('frozen', 'stolen')).toBe('stolen');
  });
});

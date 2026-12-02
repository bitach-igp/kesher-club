// MemberCardPort simulator (T-1165). Stateful, in memory: per-diem cards with a status and a count of the changes the "vendor" applied.
// Refs mimic Crowded's (T-1169): `k:<chapter>:<card>`, every part `[A-Za-z0-9_-]{1,64}`; a ref names the chapter that holds the card, so
// a ref naming another chapter is unknown. Every key is bound to an HMAC-SHA256 of its input (action and ref) under a random per-instance
// key, so the key table holds only keyed hashes and the answer's status; no card number, expiry, CVC or last four digits exists here at
// all. Failure fixtures are controls (the vendor's side, for tests), each one-shot per card and fired only by an action that WOULD change
// the status (a no-op and a refusal never reach "the vendor"): `outage` (PROVIDER_UNAVAILABLE, nothing changed) and `loseAnswer` (the
// change is applied, the call still fails PROVIDER_UNAVAILABLE). Other controls: addCard, setStatus (the vendor's side, no key, not counted),
// applied. Nothing here logs.
import { createHmac, randomBytes } from 'node:crypto';
import { Sequence } from './base.ts';
import { cardTransition, MemberCardError, type MemberCardAction, type MemberCardErrorCode, type MemberCardPort, type MemberCardResult, type MemberCardStatus } from './member-card.ts';

interface Card {
  status: MemberCardStatus;
  /** Status changes applied through the port. */
  applied: number;
}

const ID = '[A-Za-z0-9_-]{1,64}';
const CARD = new RegExp(`^k:(${ID}):(${ID})$`);
const CHAPTER = new RegExp(`^${ID}$`);
const KEY = { min: 8, max: 128 };

function fail(code: MemberCardErrorCode, message: string): never {
  throw new MemberCardError(code, message);
}

export class MemberCardSimulator implements MemberCardPort {
  private readonly macKey = randomBytes(32);
  /** key -> the MAC of its input and the status it answered. */
  private readonly keys = new Map<string, { mac: string; status: MemberCardStatus }>();
  private readonly cards = new Map<string, Card>();
  private readonly down = new Set<string>();
  private readonly lose = new Set<string>();
  private readonly ids = new Sequence('card');

  async freezeCard(cardRef: string, idempotencyKey: string): Promise<MemberCardResult> {
    return this.act('freeze', cardRef, idempotencyKey);
  }
  async unfreezeCard(cardRef: string, idempotencyKey: string): Promise<MemberCardResult> {
    return this.act('unfreeze', cardRef, idempotencyKey);
  }
  async closeCard(cardRef: string, idempotencyKey: string): Promise<MemberCardResult> {
    return this.act('close', cardRef, idempotencyKey);
  }
  async reportLost(cardRef: string, idempotencyKey: string): Promise<MemberCardResult> {
    return this.act('lost', cardRef, idempotencyKey);
  }
  async reportStolen(cardRef: string, idempotencyKey: string): Promise<MemberCardResult> {
    return this.act('stolen', cardRef, idempotencyKey);
  }

  async cardStatus(cardRef: string): Promise<MemberCardResult> {
    return { status: this.cardOf(cardRef).status };
  }

  /** Order: the key's length, the ref's shape, the key's binding, the card, the table, then the vendor. */
  private act(action: MemberCardAction, ref: string, key: string): MemberCardResult {
    if (typeof key !== 'string' || key.length < KEY.min || key.length > KEY.max) fail('VALIDATION_FAILED', 'The idempotency key must be 8 to 128 characters');
    if (typeof ref !== 'string' || !CARD.test(ref)) fail('UNKNOWN_CARD', 'Unknown card');
    const mac = createHmac('sha256', this.macKey).update(JSON.stringify([action, ref])).digest('hex');
    const bound = this.keys.get(key);
    if (bound !== undefined) {
      if (bound.mac !== mac) fail('IDEMPOTENCY_CONFLICT', 'The idempotency key was used with different input');
      return { status: bound.status };
    }
    const card = this.cardOf(ref);
    const target = cardTransition(card.status, action);
    if (target === undefined) fail('ILLEGAL_TRANSITION', 'The card cannot make that change');
    if (target !== card.status) {
      if (this.down.delete(ref)) fail('PROVIDER_UNAVAILABLE', 'The card provider is not available');
      card.status = target;
      card.applied++;
      if (this.lose.delete(ref)) fail('PROVIDER_UNAVAILABLE', 'The card provider is not available');
    }
    this.keys.set(key, { mac, status: target });
    return { status: target };
  }

  // Controls: the vendor's side, for tests.

  /** A new per-diem card in a chapter (any `[A-Za-z0-9_-]{1,64}` name; chapters exist on first use). Returns its ref. */
  addCard(chapter: string, status: MemberCardStatus = 'active'): string {
    if (typeof chapter !== 'string' || !CHAPTER.test(chapter)) fail('VALIDATION_FAILED', 'The chapter is not valid');
    const ref = `k:${chapter}:${this.ids.next()}`;
    this.cards.set(ref, { status, applied: 0 });
    return ref;
  }

  /** The vendor changes the card with no key and no port call. */
  setStatus(cardRef: string, status: MemberCardStatus): void {
    this.cardOf(cardRef).status = status;
  }

  /** The next action on this card that would change it fails PROVIDER_UNAVAILABLE and changes nothing. */
  outage(cardRef: string): void {
    this.cardOf(cardRef);
    this.down.add(cardRef);
  }

  /** The next action on this card that would change it is applied, and the call still fails PROVIDER_UNAVAILABLE. */
  loseAnswer(cardRef: string): void {
    this.cardOf(cardRef);
    this.lose.add(cardRef);
  }

  /** The number of status changes applied to this card through the port. */
  applied(cardRef: string): number {
    return this.cardOf(cardRef).applied;
  }

  private cardOf(ref: unknown): Card {
    const card = typeof ref === 'string' && CARD.test(ref) ? this.cards.get(ref) : undefined;
    return card ?? fail('UNKNOWN_CARD', 'Unknown card');
  }
}

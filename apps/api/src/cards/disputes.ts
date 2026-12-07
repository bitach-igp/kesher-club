// Card-network disputes (T-0686, REQ-CRD-008; owner decision O8, 2026-12-07: case only). A dispute event from the
// card processor opens one ops.case of kind `card_dispute` and a later won or lost event records the outcome on it.
// No money moves on any dispute event and no hold is placed: nothing here posts a journal. When the clearing
// journal for the authorisation exists, the case carries its id, so finance can propose a correction from the case
// (LedgerCorrections.propose, T-0685); finance, not this webhook, decides whether money moves.
//
// The vendor's dispute id lives only in ops.external_ref (entity `card_dispute`, whose id is the case id), which is
// what makes a second `opened` for the same dispute, under any event id, change nothing.
import { DomainError, fromWire, toWire, uuidv7, type Money } from '@zuz/domain';
import type { CardDisputeEvent } from '@zuz/ports';
import type { Database } from '../db.ts';
import { entityOf, linkRef } from '../ops/external-ref.ts';
import { openCase } from '../ops/cases.ts';
import type { InboundEvent } from '../webhooks/store.ts';
import { CLEARING_JOURNAL_KIND, endKey, lateKey } from './settlement.ts';

// `isDisputePayload` lives in settlement.ts beside `isClearingPayload`, so the dispatcher needs no import from here.

export const DISPUTE_PROVIDER = 'card-issuing';
export const DISPUTE_ENTITY = 'card_dispute';
export const DISPUTE_CASE_KIND = 'card_dispute';
export const DISPUTE_EVENTS = ['dispute.opened', 'dispute.won', 'dispute.lost'] as const;

export function parseDisputeEvent(payload: unknown): CardDisputeEvent {
  const p = payload as { eventId?: unknown; type?: unknown; disputeId?: unknown; authId?: unknown; amount?: unknown } | undefined;
  if (!p || typeof p.eventId !== 'string' || typeof p.disputeId !== 'string' || typeof p.authId !== 'string' || !p.disputeId || !DISPUTE_EVENTS.includes(p.type as (typeof DISPUTE_EVENTS)[number])) {
    throw new DomainError('VALIDATION_FAILED', 'Dispute event lacks eventId, disputeId, authId or a known type');
  }
  let amount: Money;
  try {
    amount = fromWire(p.amount as Parameters<typeof fromWire>[0]);
  } catch {
    throw new DomainError('VALIDATION_FAILED', 'Dispute amount is not money');
  }
  if (amount.minor <= 0n) throw new DomainError('VALIDATION_FAILED', 'Dispute amount must be positive');
  return { eventId: p.eventId, type: p.type as CardDisputeEvent['type'], disputeId: p.disputeId, authId: p.authId, amount };
}

export class CardDisputeService {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  /** Applies a verified dispute webhook; a replay, or a second `opened` for the same dispute, changes nothing. */
  async apply(event: InboundEvent, now: Date): Promise<{ caseId: string; changed: boolean }> {
    const d = parseDisputeEvent(event.payload);
    return d.type === 'dispute.opened' ? this.open(d, now) : this.settle(d, now);
  }

  /** The clearing journal that ended the authorisation's hold (on time, or late), if one was posted. */
  private async clearingJournal(authId: string): Promise<string | undefined> {
    const r = await this.db.query<{ id: string }>(`select id from ledger.journal where idempotency_key = any($1) and kind = $2 order by idempotency_key limit 1`, [[endKey(authId), lateKey(authId)], CLEARING_JOURNAL_KIND]);
    return r.rows[0]?.id;
  }

  private async open(d: CardDisputeEvent, now: Date): Promise<{ caseId: string; changed: boolean }> {
    const known = await entityOf(this.db, DISPUTE_ENTITY, DISPUTE_PROVIDER, d.disputeId);
    if (known) return { caseId: known, changed: false };
    const journalId = (await this.clearingJournal(d.authId)) ?? null;
    const id = uuidv7(now);
    const payload: Record<string, unknown> = {
      summary: `Card dispute ${d.amount.currency} ${d.amount.minor} on authorisation ${d.authId}`,
      authId: d.authId,
      amount: toWire(d.amount),
      journalId,
      ...(journalId === null ? { journalIdReason: 'no clearing journal found for the authorisation' } : {}),
      openedByEvent: d.eventId,
    };
    return this.db.transaction(async (tx) => {
      const inserted = await openCase(tx, { kind: DISPUTE_CASE_KIND, dedupeKey: `${DISPUTE_ENTITY}:${d.disputeId}`, severity: 'medium', payload, now, id });
      if (!inserted) {
        const again = await entityOf(tx, DISPUTE_ENTITY, DISPUTE_PROVIDER, d.disputeId);
        if (again) return { caseId: again, changed: false };
        throw new DomainError('IDEMPOTENCY_CONFLICT', `Dispute ${d.disputeId} has a case but no link`);
      }
      // The case id is new, so a link that is not written means the vendor id already points elsewhere: roll back, leave the event unprocessed.
      if (!(await linkRef(tx, { entityType: DISPUTE_ENTITY, entityId: id, provider: DISPUTE_PROVIDER, externalId: d.disputeId }))) {
        throw new DomainError('IDEMPOTENCY_CONFLICT', `External id ${d.disputeId} is already linked to another entity`);
      }
      return { caseId: id, changed: true };
    });
  }

  /**
   * Records the outcome on the case for finance to read; the case stays open for their decision. The first outcome is
   * immutable; every outcome event is appended once (by event id) to `outcomeHistory`, and a later outcome that
   * differs from the first sets `outcomeConflict` (a network can reverse a decision). Nothing here throws on that.
   */
  private async settle(d: CardDisputeEvent, now: Date): Promise<{ caseId: string; changed: boolean }> {
    const caseId = await entityOf(this.db, DISPUTE_ENTITY, DISPUTE_PROVIDER, d.disputeId);
    // Thrown, so the event stays unprocessed and the replay tool retries it once the opening event has been applied.
    if (!caseId) throw new DomainError('NOT_FOUND', `No case for dispute ${d.disputeId}`);
    const row = await this.db.query<{ auth_id: string | null }>(`select payload->>'authId' as auth_id from ops.case where id = $1`, [caseId]);
    if (row.rows[0]?.auth_id !== d.authId) throw new DomainError('VALIDATION_FAILED', `Dispute ${d.disputeId} event names a different authorisation than its case`);
    const outcome = d.type === 'dispute.won' ? 'won' : 'lost';
    const r = await this.db.query(
      `update ops.case set payload = payload
          || case when payload->>'outcome' is null then jsonb_build_object('outcome', $2::text, 'outcomeEventId', $3::text, 'outcomeAt', $4::text) else '{}'::jsonb end
          || jsonb_build_object('outcomeHistory', coalesce(payload->'outcomeHistory', '[]'::jsonb) || jsonb_build_array(jsonb_build_object('outcome', $2::text, 'eventId', $3::text, 'at', $4::text)))
          || case when payload->>'outcome' is not null and payload->>'outcome' <> $2::text then jsonb_build_object('outcomeConflict', true) else '{}'::jsonb end
        where id = $1 and not (coalesce(payload->'outcomeHistory', '[]'::jsonb) @> jsonb_build_array(jsonb_build_object('eventId', $3::text)))`,
      [caseId, outcome, d.eventId, now.toISOString()],
    );
    return { caseId, changed: r.rowCount > 0 };
  }
}

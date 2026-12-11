// ProjectionCardService (T-1446, REQ-CRD-005, REQ-LED-003; ADR-019 decision 2 part 2): a card's authorizations as insert-only status rows of the
// projection (migration 0051), read through MemberCardPort.authorizations (T-1445), behind `ledger.projection` AND `ledger.projection.cardAuthorizations`.
//
// - An authorization is NEVER an entry, a journal or a balance: this file writes only ledger.projection_authorization and its ops.external_ref key. The bank's
//   `available` already reflects holds, and the reconciliation compare uses posted rows only.
// - The key of a row is `<cardRef>|<authorizationRef>|<status>|<amountMinor>` (entity_type `projection_authorization`): a new status or a changed amount is a
//   new row, the same observation twice is one row. Each observation is its own transaction (ref first, `on conflict do nothing`, then the row only if new).
// - The merchant's name and location and the decline reason are not returned by the port and so cannot be stored. Nothing here logs.
// - `isMemberCardPort` does not include `authorizations` (T-1445), so this file checks `typeof port.authorizations === 'function'` itself.
// Open owner questions (card timing, card features) decide WHEN the flag turns on and what a later read shows, not what is stored here.
import { DomainError, uuidv7 } from '@zuz/domain';
import { isMemberCardPort, MEMBER_CARD_DOMAIN_CODE, MemberCardError, type MemberCardPort } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import { PERDIEM_CARD_REF } from '../cards/per-diem-card.ts';
import { openCase } from '../ops/cases.ts';
import { entityOf, linkRef, refOf } from '../ops/external-ref.ts';
import { PROJECTION_FLAG } from './projection.ts';

export const PROJECTION_CARD_FLAG = 'ledger.projection.cardAuthorizations';
export const PROJECTION_AUTHORIZATION_REF = 'projection_authorization';
/** A hint re-lists this far back: the bank shows an authorization a few seconds after it is made (the same overlap as T-1439). */
export const AUTHORIZATION_HINT_MS = 15 * 60_000;

export interface ProjectionCardServiceDeps {
  db: Database;
  flags: FeatureFlags;
  /** The card binding as the registry gave it, or none. Checked on every call: it must pass `isMemberCardPort` AND have `authorizations`. */
  port: unknown;
  /** The ops.external_ref provider of the card binding (the provider of `perdiem_card`). */
  provider: string;
}

export interface IngestCardInput {
  accountId: string;
  cardRef: string;
  from: Date;
  to: Date;
  now: Date;
}

export interface IngestCardResult {
  /** Observations posted by this call. */
  posted: number;
  /** Observations the listing held (new or already posted). */
  seen: number;
}

const FAILED = 'The card authorizations could not be read';
const MCC = /^[0-9]{4}$/;

export class ProjectionCardService {
  private readonly d: ProjectionCardServiceDeps;
  constructor(deps: ProjectionCardServiceDeps) {
    this.d = deps;
  }

  /** Posts the authorizations of one card with `from <= createdAt < to`. Rows posted stay if the read fails part-way. */
  async ingestCardWindow(i: IngestCardInput): Promise<IngestCardResult> {
    if (!(await this.d.flags.isOn(PROJECTION_FLAG)) || !(await this.d.flags.isOn(PROJECTION_CARD_FLAG))) throw new DomainError('FEATURE_OFF', 'Card authorizations are not enabled');
    const port = this.d.port;
    if (!isMemberCardPort(port) || typeof (port as Partial<MemberCardPort>).authorizations !== 'function') throw new DomainError('FEATURE_OFF', 'Card authorizations are not available');
    const account = (await this.d.db.query<{ subject_id: string; currency: string }>(`select subject_id, currency::text as currency from ledger.projection_account where id = $1 and kind = 'per_diem'`, [i.accountId])).rows[0];
    if (!account || (await refOf(this.d.db, PERDIEM_CARD_REF, account.subject_id, this.d.provider)) !== i.cardRef) throw new DomainError('NOT_FOUND', 'The card is not known');
    if (account.currency !== 'USD') throw new DomainError('VALIDATION_FAILED', 'Only USD accounts are projected');
    if (!(i.from.getTime() < i.to.getTime()) || i.to.getTime() > i.now.getTime()) throw new DomainError('VALIDATION_FAILED', 'The window is empty or ends in the future');

    const out: IngestCardResult = { posted: 0, seen: 0 };
    try {
      for await (const a of port.authorizations({ cardRef: i.cardRef, from: i.from.toISOString(), to: i.to.toISOString() })) {
        const created = new Date(a.createdAt);
        if (a.amount.currency !== 'USD' || typeof a.amount.minor !== 'bigint' || a.amount.minor < 0n) throw new DomainError('VALIDATION_FAILED', 'An authorization amount must be USD and not negative');
        if (a.authorizationRef === '' || a.authorizationRef.includes('|') || Number.isNaN(created.getTime())) throw new DomainError('VALIDATION_FAILED', 'An authorization has a shape the projection cannot key');
        // A row outside [from, to) means the port broke its contract: refused, not posted.
        if (created.getTime() < i.from.getTime() || created.getTime() >= i.to.getTime()) throw new DomainError('VALIDATION_FAILED', 'A listed authorization is outside the window');
        const key = `${i.cardRef}|${a.authorizationRef}|${a.status}|${a.amount.minor}`;
        const posted = await this.d.db.transaction(async (tx) => {
          const id = uuidv7(i.now);
          if (!(await linkRef(tx, { entityType: PROJECTION_AUTHORIZATION_REF, entityId: id, provider: this.d.provider, externalId: key }))) return false;
          await tx.query(
            `insert into ledger.projection_authorization (id, account_id, status, amount_minor, currency, mcc, observed_at, bank_created_at) values ($1, $2, $3, $4, 'USD', $5, $6, $7)`,
            [id, i.accountId, a.status, a.amount.minor, a.mcc !== undefined && MCC.test(a.mcc) ? a.mcc : null, i.now, created],
          );
          return true;
        });
        out.seen += 1;
        if (posted) out.posted += 1;
      }
    } catch (e) {
      if (e instanceof MemberCardError) throw new DomainError(MEMBER_CARD_DOMAIN_CODE[e.code], FAILED);
      throw e;
    }
    return out;
  }
}

/** Opened by the hint when the listing is refused as invalid (a bad currency, a row outside the window): ids and instants only. */
export const PROJECTION_AUTHORIZATION_REJECTED_CASE = 'projection_authorization_rejected';

/**
 * The `authorization` handler of the Crowded webhook: the per-diem account that holds this card ref (`perdiem_card` under the card provider,
 * then the projection account of that enrolment), and `[receivedAt - 15 minutes, now)` re-listed. The window starts at the event's own arrival, not at
 * the processing time, so a hint that failed (a 503) and is replayed an hour later still lists the authorization it was about. No stored card ref or no
 * projection account: nothing. A provider or database throw is the caller's: the row stays unprocessed for the replay job. A VALIDATION_FAILED is
 * the listing's own fault and would fail the same way on every replay, so it is bounded: one case per account and window (ids and instants only)
 * and the event is done.
 */
export function authorizationHint(db: Database, service: ProjectionCardService, provider: string): (cardRef: string, now: Date, receivedAt: Date) => Promise<void> {
  return async (cardRef, now, receivedAt) => {
    const enrolment = await entityOf(db, PERDIEM_CARD_REF, provider, cardRef);
    if (enrolment === undefined) return;
    const account = (await db.query<{ id: string }>(`select id from ledger.projection_account where kind = 'per_diem' and subject_id = $1 and currency = 'USD'`, [enrolment])).rows[0];
    if (!account) return;
    const from = new Date(receivedAt.getTime() - AUTHORIZATION_HINT_MS);
    if (from.getTime() >= now.getTime()) return;
    try {
      await service.ingestCardWindow({ accountId: account.id, cardRef, from, to: now, now });
    } catch (e) {
      if (!(e instanceof DomainError)) throw e;
      // A flag turned off between the check and the call: dropped like any other hint while the projection is off.
      if (e.code === 'FEATURE_OFF') return;
      if (e.code !== 'VALIDATION_FAILED') throw e;
      await openCase(db, {
        kind: PROJECTION_AUTHORIZATION_REJECTED_CASE,
        dedupeKey: `projection-authorization:${account.id}:${from.toISOString()}`,
        severity: 'medium',
        payload: { accountId: account.id, from: from.toISOString(), to: now.toISOString() },
        now,
      });
    }
  };
}

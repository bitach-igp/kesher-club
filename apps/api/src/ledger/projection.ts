// ProjectionService (T-1437, REQ-LED-003, REQ-WAL-008; ADR-019 decision 2 part 2; owner decision R4: the LISTING is the record, an event is a hint).
// Posts a listed window of one bank account into the read-only memo tables of migration 0050. A projection row is what the bank told us: it is
// NOT a journal, never touches TransferService or ledger.journal, and moves no money.
//
// - The bank key of a row is `<accountRef>|<transactionRef>` in ops.external_ref (`projection_entry`). Crowded gives both sides of one book
//   transfer the same transaction id, so the transaction ref alone is NOT unique across accounts: never key by it alone.
// - Each row is its own transaction (ref first, `on conflict do nothing`, then the entry only if the ref was new), so a replay or a retry of an
//   overlapping window posts only what is missing, and a row that has been posted is final.
// - After the last row, ONE transaction writes the balance snapshot and moves `ops.projection_cursor.listed_through`, and only forward.
// - No memo, name, phone, email or vendor ref goes into a ledger.* column, an error message, a case payload or a log line.
import { DomainError, uuidv7, type Money } from '@zuz/domain';
import { MemberAccountError, type MemberAccountPort } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { openCase } from '../ops/cases.ts';
import { entityOf, linkRef, refOf } from '../ops/external-ref.ts';
import { PER_DIEM_FLAG } from '../wallet/member-accounts.ts';
import { linkEntry } from './projection-link.ts';

export const PROJECTION_FLAG = 'ledger.projection';
export const PROJECTION_ENTRY_REF = 'projection_entry';
export const PROJECTION_ACCOUNT_REF = 'projection_account';
/**
 * ops.external_ref is unique on (provider, external_id) ALONE, and the wallet already binds the same account ref as `perdiem_account`. So the
 * projection account's id lives in its own namespace, `pa|<accountRef>`, under the same provider. It cannot collide with an entry key
 * `<accountRef>|<transactionRef>` because `ensureAccount` refuses an accountRef that contains `|` or is exactly `pa` (the first segment of an
 * entry key is an accountRef, so it is never `pa`), and no other entity type's id has that shape (Crowded refs are `h:`, `o:`, `d:`, `p:`, `t:`).
 */
export const PROJECTION_ACCOUNT_PREFIX = 'pa|';
const accountKey = (accountRef: string): string => `${PROJECTION_ACCOUNT_PREFIX}${accountRef}`;
/** Opened here when a posted key is listed again with another direction, amount or time. */
export const PROJECTION_ROW_CHANGED_CASE = 'projection_row_changed';
/** Opened by T-1442 (reconciliation); exported here so api, admin and worker share one name. */
export const PROJECTION_BREAK_CASE = 'projection_break';
/** Opened by T-1442; same reason. */
export const PROJECTION_STALE_CASE = 'projection_stale';

export type ProjectionKind = 'per_diem' | 'home';

export interface ProjectionRow {
  /** The vendor's transaction id. Not unique across accounts: the entry key is `<accountRef>|<transactionRef>`. */
  transactionRef: string;
  paymentRef?: string;
  kind: 'credit' | 'debit';
  amount: Money;
  postedAt: Date;
}

export interface ProjectionSource {
  kind: ProjectionKind;
  /** The ops.external_ref provider of the account ref and of the entry keys. */
  provider: string;
  /** The rows with `from <= postedAt < to`. The row carries no memo: a source drops it. */
  rows(accountRef: string, from: Date, to: Date): AsyncIterable<ProjectionRow>;
  figures(accountRef: string): Promise<{ balance: Money; available?: Money }>;
}

/** The per-diem source over a MemberAccountPort. The vendor's memo is dropped here and goes no further. */
export function perDiemSource(port: MemberAccountPort, provider: string): ProjectionSource {
  return {
    kind: 'per_diem',
    provider,
    async *rows(accountRef, from, to) {
      for await (const t of port.transactions({ accountRef, from: from.toISOString(), to: to.toISOString() })) {
        yield {
          transactionRef: t.transactionRef,
          ...(t.paymentRef !== undefined ? { paymentRef: t.paymentRef } : {}),
          kind: t.kind,
          amount: t.amount,
          postedAt: new Date(t.postedAt),
        };
      }
    },
    async figures(accountRef) {
      const v = await port.account(accountRef);
      return { balance: v.balance, available: v.available };
    },
  };
}

export interface EnsureAccountInput {
  kind: ProjectionKind;
  subjectId: string;
  accountRef: string;
  provider: string;
  currency: 'USD';
  market: 'IL' | 'US';
  now: Date;
}

/**
 * The projection account of this subject, made once; its vendor ref is an ops.external_ref row. The same subject answers the same id. An
 * `accountRef` already bound to another subject (or a subject already bound to another ref) is IDEMPOTENCY_CONFLICT and writes nothing.
 */
export async function ensureAccount(db: Database, i: EnsureAccountInput): Promise<string> {
  if (i.accountRef === '' || i.accountRef === 'pa' || i.accountRef.includes('|')) throw new DomainError('VALIDATION_FAILED', 'The account ref has a shape the projection cannot key');
  const key = accountKey(i.accountRef);
  return db.transaction(async (tx) => {
    const made = await tx.query<{ id: string }>(
      `insert into ledger.projection_account (id, kind, subject_id, currency, market, opened_at) values ($1, $2, $3, $4, $5, $6)
       on conflict (kind, subject_id, currency) do nothing returning id`,
      [uuidv7(i.now), i.kind, i.subjectId, i.currency, i.market, i.now],
    );
    const id = made.rows[0]?.id ?? (await tx.query<{ id: string }>('select id from ledger.projection_account where kind = $1 and subject_id = $2 and currency = $3', [i.kind, i.subjectId, i.currency])).rows[0]!.id;
    await linkRef(tx, { entityType: PROJECTION_ACCOUNT_REF, entityId: id, provider: i.provider, externalId: key });
    const bound = await entityOf(tx, PROJECTION_ACCOUNT_REF, i.provider, key);
    const mine = await refOf(tx, PROJECTION_ACCOUNT_REF, id, i.provider);
    // Throwing rolls back the account made above: a refused call writes nothing.
    if (bound !== id || mine !== key) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The account is already bound to another subject');
    return id;
  });
}

export interface IngestInput {
  accountId: string;
  from: Date;
  to: Date;
  now: Date;
}

export interface IngestResult {
  /** Rows posted by this call. */
  posted: number;
  /** Rows the listing held (posted, already posted, or changed). */
  seen: number;
  /** Rows already posted that the listing now shows differently (each opens one case, once). */
  changed: number;
  /** False when the window left a gap after the cursor: the rows are posted and the snapshot written, the cursor stays. */
  cursorAdvanced: boolean;
}

export interface ProjectionServiceDeps {
  db: Database;
  flags: FeatureFlags;
  /** One injected source per account kind; T-1438 adds `home` without editing this file. */
  sources: Readonly<Partial<Record<ProjectionKind, ProjectionSource>>>;
}

const SOURCE_FAILED = 'The bank listing could not be read';

/** A source's failure with a domain meaning; anything else is rethrown untouched. Messages are fixed text. */
function mapSourceError(e: unknown): unknown {
  if (!(e instanceof MemberAccountError)) return e;
  if (e.code === 'PROVIDER_UNAVAILABLE') return new DomainError('PROVIDER_UNAVAILABLE', SOURCE_FAILED);
  if (e.code === 'UNKNOWN_ACCOUNT') return new DomainError('NOT_FOUND', 'The bank account is not known');
  if (e.code === 'VALIDATION_FAILED') return new DomainError('VALIDATION_FAILED', SOURCE_FAILED);
  // The port's own mapping: a duplicate mobile and a key conflict are both state conflicts.
  if (e.code === 'IDEMPOTENCY_CONFLICT' || e.code === 'DUPLICATE_MOBILE') return new DomainError('IDEMPOTENCY_CONFLICT', 'The bank refused the request as a conflict');
  return e;
}

export class ProjectionService {
  private readonly d: ProjectionServiceDeps;
  constructor(deps: ProjectionServiceDeps) {
    this.d = deps;
  }

  /** Posts one listed window. Rows already committed stay if the source fails part-way; the cursor moves only on a whole window. */
  async ingestWindow(i: IngestInput): Promise<IngestResult> {
    if (!(await this.d.flags.isOn(PROJECTION_FLAG)) || !(await this.d.flags.isOn(PER_DIEM_FLAG))) throw new DomainError('FEATURE_OFF', 'The projection is not enabled');
    const account = (await this.d.db.query<{ kind: ProjectionKind; currency: string }>('select kind, currency::text as currency from ledger.projection_account where id = $1', [i.accountId])).rows[0];
    const source = account ? this.d.sources[account.kind] : undefined;
    const bound = account && source ? await refOf(this.d.db, PROJECTION_ACCOUNT_REF, i.accountId, source.provider) : undefined;
    const accountRef = bound?.startsWith(PROJECTION_ACCOUNT_PREFIX) ? bound.slice(PROJECTION_ACCOUNT_PREFIX.length) : undefined;
    if (!account || !source || accountRef === undefined) throw new DomainError('NOT_FOUND', 'The projection account is not known');
    if (account.currency !== 'USD') throw new DomainError('VALIDATION_FAILED', 'Only USD accounts are projected');
    // A cursor past `now` would claim a listing of rows the bank has not posted yet.
    if (!(i.from.getTime() < i.to.getTime()) || i.to.getTime() > i.now.getTime()) throw new DomainError('VALIDATION_FAILED', 'The window is empty or ends in the future');

    const out: IngestResult = { posted: 0, seen: 0, changed: 0, cursorAdvanced: false };
    try {
      for await (const row of source.rows(accountRef, i.from, i.to)) {
        // A row outside [from, to) is refused, not posted: the window is what the cursor will claim was listed, and a source that strays has broken its contract.
        if (row.postedAt.getTime() < i.from.getTime() || row.postedAt.getTime() >= i.to.getTime()) throw new DomainError('VALIDATION_FAILED', 'A listed row is outside the window');
        const r = await this.postRow(i.accountId, source.provider, accountRef, row, i.now);
        out.seen += 1;
        if (r === 'posted') out.posted += 1;
        if (r === 'changed') out.changed += 1;
      }
      const f = await source.figures(accountRef);
      if (f.balance.currency !== 'USD' || (f.available !== undefined && f.available.currency !== 'USD')) throw new DomainError('VALIDATION_FAILED', 'Only USD figures are projected');
      await this.d.db.transaction(async (tx) => {
        await tx.query(
          `insert into ledger.projection_balance (id, account_id, balance_minor, available_minor, currency, read_at) values ($1, $2, $3, $4, 'USD', $5)`,
          [uuidv7(i.now), i.accountId, f.balance.minor, f.available?.minor ?? null, i.now],
        );
        out.cursorAdvanced = await advanceCursor(tx, i.accountId, i.from, i.to, i.now);
      });
    } catch (e) {
      throw mapSourceError(e);
    }
    return out;
  }

  private async postRow(accountId: string, provider: string, accountRef: string, row: ProjectionRow, now: Date): Promise<'posted' | 'seen' | 'changed'> {
    if (row.amount.currency !== 'USD') throw new DomainError('VALIDATION_FAILED', 'Only USD rows are projected');
    if (typeof row.amount.minor !== 'bigint' || row.amount.minor <= 0n) throw new DomainError('VALIDATION_FAILED', 'A row amount must be above zero');
    if (Number.isNaN(row.postedAt.getTime())) throw new DomainError('VALIDATION_FAILED', 'A row time is not a date');
    const key = `${accountRef}|${row.transactionRef}`;
    return this.d.db.transaction(async (tx) => {
      const entryId = uuidv7(now);
      if (await linkRef(tx, { entityType: PROJECTION_ENTRY_REF, entityId: entryId, provider, externalId: key })) {
        await tx.query(
          `insert into ledger.projection_entry (id, account_id, direction, amount_minor, currency, posted_at, recorded_at) values ($1, $2, $3, $4, 'USD', $5, $6)`,
          [entryId, accountId, row.kind, row.amount.minor, row.postedAt, now],
        );
        if (row.paymentRef !== undefined) await linkEntry(tx, { entryId, provider, paymentRef: row.paymentRef, now });
        return 'posted' as const;
      }
      const existingId = await entityOf(tx, PROJECTION_ENTRY_REF, provider, key);
      const e = existingId === undefined ? undefined : (await tx.query<{ direction: string; amount_minor: string; posted_at: Date | string }>('select direction, amount_minor, posted_at from ledger.projection_entry where id = $1', [existingId])).rows[0];
      if (existingId === undefined || !e) throw new DomainError('NOT_FOUND', 'The projection entry is not known');
      if (e.direction === row.kind && BigInt(e.amount_minor) === row.amount.minor && new Date(e.posted_at).getTime() === row.postedAt.getTime()) {
        // T-1441: a row listed before its instruction stored the payment ref is linked on a later listing. A row shown differently is not linked.
        if (row.paymentRef !== undefined) await linkEntry(tx, { entryId: existingId, provider, paymentRef: row.paymentRef, now });
        return 'seen' as const;
      }
      await openCase(tx, {
        kind: PROJECTION_ROW_CHANGED_CASE,
        dedupeKey: `projection-row:${existingId}`,
        severity: 'high',
        // Ids, directions, minor amounts as strings and instants only: no vendor ref, no memo.
        payload: {
          entryId: existingId,
          accountId,
          posted: { direction: e.direction, amountMinor: e.amount_minor, postedAt: new Date(e.posted_at).toISOString() },
          listed: { direction: row.kind, amountMinor: row.amount.minor.toString(), postedAt: row.postedAt.toISOString() },
        },
        now,
      });
      return 'changed' as const;
    });
  }
}

/**
 * Moves `listed_through` forward only, and only over a window that touches or overlaps what is already listed (`from <= listed_through`), so it
 * never jumps a gap; with no cursor yet any window starts one. An equal `to` refreshes `updated_at`. True iff the row was written.
 */
async function advanceCursor(db: SqlClient, accountId: string, from: Date, through: Date, now: Date): Promise<boolean> {
  const r = await db.query(
    `insert into ops.projection_cursor (account_id, listed_through, updated_at) values ($1, $2, $3)
     on conflict (account_id) do update set listed_through = excluded.listed_through, updated_at = excluded.updated_at
     where ops.projection_cursor.listed_through <= excluded.listed_through and ops.projection_cursor.listed_through >= $4
     returning account_id`,
    [accountId, through, now, from],
  );
  return r.rows.length > 0;
}

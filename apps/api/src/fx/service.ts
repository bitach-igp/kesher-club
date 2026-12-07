// FX (T-0509, REQ-FX-001/002; T-0513, REQ-FX-003/004): a USD/ILS quote locks for 30 seconds with the
// rate, the markup and the total. The rate is the club's published one (ADR-007): the member leg is priced
// from RateService, never from the vendor's live rate, and the quote and the journal carry the rate
// version; without a valid rate the quote is refused with PROVIDER_UNAVAILABLE. The markup comes from the
// member's active plan (the default when they have none) and rides the journal in basis points. The vendor
// (FxPort) is the hedge (T-1196: the first-attempted provider is recorded before the vendor convert, ops.fx_hedge_attempt, and every
// retry stays on it; one pinned re-quote after a definite QUOTE_EXPIRED): convert() executes the vendor leg and records the
// vendor fill on the journal, so reconciliation can watch fx_position against it. Quotes are rows in
// ops.fx_quote (T-0522, ADR-014 decision 8): any API instance converts a quote another issued, and a quote
// is spent once, claimed by the conversion's Idempotency-Key, so only a retry under that key may use it
// again. Every conversion is a transfer of kind 'fx' keyed by the Idempotency-Key.
// A failed vendor leg closes the conversion (T-0520, SEQ-08, ADR-014 decision 7): a reject fails it and voids
// the quote with no journal; an outage keeps it submitted for a retry with the same key while the quote lives;
// a retry after the quote is gone fails it; and voidStale (the worker's sweep) fails whatever is still
// submitted once its quote can no longer be alive. Nothing stays submitted for ever.
import { add, applyBps, DomainError, fromWire, money, sub, toWire, uuidv7, type Currency, type Money } from '@zuz/domain';
import { applyRate, FxError, RATE_SCALE, type FxConversion, type FxPort, type FxQuote } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { MembershipService } from '../billing/memberships.ts';
import { DEFAULT_FX_MARKUP_BPS, type PlanService } from '../billing/plans.ts';
import type { Database } from '../db.ts';
import type { AccountService } from '../ledger/accounts.ts';
import type { PostgresLedger } from '../ledger/post.ts';
import type { Transfer, TransferService } from '../transfers/service.ts';
import { settleKey } from '../transfers/journal-keys.ts';
import type { RateService } from './rates.ts';

export const FX_FLAG = 'fx.enabled';
export const FX_JOURNAL_KIND = 'fx';
export const QUOTE_TTL_MS = 30_000;
/** A submitted conversion this long after it was submitted has outlived its quote by a wide margin: void it. */
export const STALE_CONVERSION_MS = QUOTE_TTL_MS + 5 * 60_000;

/** The OpenAPI `FxQuote`. */
export interface FxQuoteView {
  quoteId: string;
  from: ReturnType<typeof toWire>;
  total: ReturnType<typeof toWire>;
  markup: ReturnType<typeof toWire>;
  markupBps: number;
  /** Decimal string for display only; money never flows through it. */
  rate: string;
  /** The club rate version the quote was priced from (REQ-FX-003). */
  rateVersion: number;
  /** When the server priced it (T-0533): a client times the lock as expiresAt − quotedAt, never against its own clock. */
  quotedAt: string;
  expiresAt: string;
}

/** The OpenAPI `FxConversion`. */
export interface FxConversionView {
  conversionId: string;
  quoteId: string;
  from: ReturnType<typeof toWire>;
  total: ReturnType<typeof toWire>;
  status: 'settled' | 'failed';
}

interface HeldQuote {
  partyId: string;
  quote: FxQuote;
  rateId: string;
  rateVersion: number;
  quotedAt: string;
  /** The Idempotency-Key of the conversion that claimed it, if one has. */
  spentKey?: string;
}

interface HedgeAttempt {
  id: string;
  attempt: 1 | 2;
  /** The config name of the provider that issued the vendor quote. */
  provider: string;
  /** The router's `<provider>:<id>` (or the bare vendor id on a single port): what `convert` takes. */
  vendorQuoteId: string;
}

interface QuoteRow {
  id: string;
  party_id: string;
  from_minor: string;
  from_currency: Currency;
  to_currency: Currency;
  rate_scaled: string;
  markup_bps: string;
  total_minor: string;
  markup_minor: string;
  rate_id: string;
  rate_version: number;
  expires_at: string | Date;
  created_at: string | Date;
  spent_key: string | null;
}

interface Deps {
  db: Database;
  port: FxPort;
  rates: RateService;
  ledger: PostgresLedger;
  accounts: AccountService;
  transfers: TransferService;
  memberships: MembershipService;
  plans: PlanService;
  flags: FeatureFlags;
}

/** 3_710_000n → "3.710000". */
export function rateString(rateScaled: bigint): string {
  const whole = rateScaled / RATE_SCALE;
  const frac = (rateScaled % RATE_SCALE).toString().padStart(6, '0');
  return `${whole}.${frac}`;
}

export { settleKey };
/** Attempt 2 of the hedge leg converts under this key (attempt 1 under the conversion's own key). */
export const hedgeKey = (workflowId: string): string => `${workflowId}:hedge:2`;
/** The amount moves wallet → pending under this key before the vendor is called (T-0546, F51); `unreserveKey` reverses it, once. */
export const reserveKey = (workflowId: string): string => `${workflowId}:reserve`;
export const unreserveKey = (workflowId: string): string => `${workflowId}:unreserve`;

export class FxService {
  private readonly d: Deps;
  constructor(d: Deps) {
    this.d = d;
  }

  /** POST /fx/quotes: the member's plan sets the markup; the purse must cover the amount now. Idempotent by key. */
  async quote(partyId: string, body: unknown, key: string, now: Date): Promise<FxQuoteView> {
    if (!(await this.d.flags.isOn(FX_FLAG))) throw new DomainError('FEATURE_OFF', 'Currency conversion is not enabled yet');
    const prior = await this.quoteByKey(partyId, key);
    if (prior) return view(prior);
    const { from, to } = parse(body);
    const purse = (await this.d.accounts.purses(partyId)).find((p) => p.currency === from.currency)!;
    if (purse.available.minor < from.minor) throw new DomainError('INSUFFICIENT_FUNDS', 'Not enough in the purse to convert', { available: purse.available.minor.toString(), currency: from.currency });
    const markupBps = await this.markupFor(partyId);
    // The club rate, or PROVIDER_UNAVAILABLE when none is valid now (REQ-FX-004): nothing is guessed.
    const rate = await this.d.rates.rateFor(from.currency, to, now);
    const gross = money(applyRate(from.minor, rate.rateScaled), to);
    const markup = applyBps(gross, markupBps);
    const quote: FxQuote = { quoteId: `cq_${uuidv7(now)}`, from, to, rateScaled: rate.rateScaled, markupBps, total: sub(gross, markup), markup, expiresAt: new Date(now.getTime() + QUOTE_TTL_MS).toISOString() };
    await this.d.db.query(
      `insert into ops.fx_quote (id, party_id, idempotency_key, from_minor, from_currency, to_currency, rate_scaled, markup_bps, total_minor, markup_minor, rate_id, rate_version, market, expires_at, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) on conflict (party_id, idempotency_key) do nothing`,
      [quote.quoteId, partyId, key, from.minor.toString(), from.currency, to, rate.rateScaled.toString(), markupBps.toString(), quote.total.minor.toString(), markup.minor.toString(), rate.rateId, rate.version, this.d.transfers.market, quote.expiresAt, now],
    );
    // The same key raced on another instance: its quote is the one.
    return view((await this.quoteByKey(partyId, key))!);
  }

  /** POST /fx/conversions: convert at a live quote, once per key; QUOTE_EXPIRED after 30 s. */
  async convert(partyId: string, body: unknown, key: string, now: Date): Promise<FxConversionView> {
    if (!(await this.d.flags.isOn(FX_FLAG))) throw new DomainError('FEATURE_OFF', 'Currency conversion is not enabled yet');
    const b = (body ?? {}) as { quoteId?: unknown };
    if (typeof b.quoteId !== 'string' || !b.quoteId) throw new DomainError('VALIDATION_FAILED', 'quoteId is required');
    const existing = await this.d.transfers.byKey(key);
    if (existing) {
      if (existing.kind !== 'fx' || existing.fromPartyId !== partyId) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key already names another operation');
      if (existing.state === 'settled') return this.settledView(existing);
      if (existing.state === 'failed') throw failedConversion(existing);
      // The settle journal posted and the process died before the transfer settled: finish it with that journal. Nothing is reserved,
      // asked of the vendor, returned or failed again, whatever the state of the quote by now.
      if (existing.state === 'submitted') {
        const posted = await this.journalIdOf(settleKey(key));
        if (posted) return this.settledView(await this.d.transfers.apply(existing.id, 'settle', now, { journalId: posted }));
      }
    }
    // Under a key already in flight the only quote that may be presented is the one the key spent (T-1234); a submitted conversion that no
    // quote carries (its claim is gone) takes none, so nothing is claimed against its reserve. Any other answers 409 before
    // anything is claimed, voided, reserved, asked of the vendor or posted.
    if (existing) {
      const spent = await this.spentQuoteId(partyId, key);
      if ((spent === undefined && existing.state === 'submitted') || (spent !== undefined && spent !== b.quoteId)) throw otherQuote(b.quoteId);
    }
    const held = await this.quoteById(b.quoteId);
    if (!held || held.partyId !== partyId || (held.spentKey !== undefined && held.spentKey !== key)) {
      // Unknown, another member's, or spent by another conversion. (Under an in-flight key this is answered above, never closed.)
      throw new DomainError('QUOTE_EXPIRED', 'This quote is no longer available; get a fresh one', { quoteId: b.quoteId });
    }
    if (now.getTime() > Date.parse(held.quote.expiresAt)) {
      if (existing?.state === 'submitted') await this.void(existing, 'QUOTE_EXPIRED', 'quote expired before the vendor confirmed', now);
      throw new DomainError('QUOTE_EXPIRED', 'This quote expired after 30 seconds; get a fresh one', { quoteId: b.quoteId, expiredAt: held.quote.expiresAt });
    }
    const q = held.quote;
    // A retry of a conversion already reserved has its amount out of `available` already: the check is for the first try.
    const alreadyReserved = existing !== undefined && (await this.journalIdOf(reserveKey(key))) !== undefined;
    const purse = (await this.d.accounts.purses(partyId)).find((p) => p.currency === q.from.currency)!;
    if (!alreadyReserved && purse.available.minor < q.from.minor) throw new DomainError('INSUFFICIENT_FUNDS', 'Not enough in the purse to convert', { available: purse.available.minor.toString(), currency: q.from.currency });
    // Spend the quote under this key before anything moves; one quote per key, and keys are global (T-1234).
    await this.claim(partyId, q.quoteId, key, now);

    let t: Transfer = existing ?? (await this.d.transfers.create({ idempotencyKey: key, kind: 'fx', fromPartyId: partyId, toPartyId: partyId, amount: q.from }, now));
    if (t.kind !== 'fx' || t.fromPartyId !== partyId) {
      // The claim can commit before its transfer exists: `create` handed back another member's conversion, or another operation, under
      // this key. Release the quote (it stays usable under another key) and carry on with nothing.
      await this.d.db.query(`update ops.fx_quote set spent_key = null, spent_at = null where id = $1 and spent_key = $2`, [q.quoteId, key]);
      throw otherQuote(q.quoteId);
    }
    if (t.state === 'created') {
      try {
        t = await this.d.transfers.apply(t.id, 'submit', now);
      } catch (e) {
        // Another retry of this key got there first. Carry on only if it is still submitted; a settled or failed conversion answers as its replay does.
        const cur = await this.d.transfers.get(t.id);
        if (cur?.state === 'settled') return this.settledView(cur);
        if (cur?.state === 'failed') throw failedConversion(cur);
        if (cur?.state !== 'submitted') throw e;
        t = cur;
      }
    }
    // The amount leaves `available` before the vendor is asked (wallet → pending): a card authorisation or another conversion during
    // the call cannot spend it. The journal below posts from pending; a void returns it once. Idempotent by key.
    await this.reserve(partyId, q.from, t, key, now);
    // The vendor leg is the hedge (T-1196): the provider of the first vendor quote is recorded before the only call that can fill,
    // and every retry stays on it. A reject closes the conversion; an outage or anything unclassified leaves it submitted.
    const leg = await this.hedge(t, q, key, now);
    const conversion = leg.conversion;
    const journal = await this.post(partyId, q, held, conversion.conversionId, conversion.rateScaled, conversion.total, t.id, key, now, leg);
    try {
      await this.d.transfers.apply(t.id, 'settle', now, { journalId: journal.id });
    } catch (e) {
      // Two retries of one key can both reach here (one fill, one journal): the loser finds the transfer settled already.
      if ((await this.d.transfers.get(t.id))?.state !== 'settled') throw e;
    }
    return { conversionId: conversion.conversionId, quoteId: q.quoteId, from: toWire(q.from), total: toWire(q.total), status: 'settled' };
  }

  /**
   * The hedge leg (T-1196, REQ-FX-006/007). With no attempt row the vendor quote is asked unpinned (the router may fall back: a
   * vendor quote fills nothing) and attempt 1 is recorded before it is converted under the conversion's key. With attempt rows
   * the highest one is replayed on its own provider and key, never re-quoted unpinned. Only a definite QUOTE_EXPIRED on attempt 1
   * asks ONE fresh quote pinned to that provider (attempt 2, key `{key}:hedge:2`); on attempt 2 it closes the conversion.
   */
  private async hedge(t: Transfer, q: FxQuote, key: string, now: Date): Promise<{ conversion: FxConversion; provider: string; attempt: number }> {
    let attempt = (await this.attempts(t.id)).at(-1);
    if (!attempt) {
      let vq: FxQuote;
      try {
        vq = await this.d.port.quote({ from: q.from, to: q.total.currency, markupBps: 0n });
      } catch (e) {
        throw await this.afterVendorError(t, e, 'quote', now);
      }
      attempt = await this.record(t.id, 1, vq, now);
    }
    for (;;) {
      try {
        const conversion = await this.d.port.convert(attempt.vendorQuoteId, attempt.attempt === 1 ? key : hedgeKey(key));
        return { conversion, provider: attempt.provider, attempt: attempt.attempt };
      } catch (e) {
        if (attempt.attempt !== 1 || !(e instanceof FxError) || e.code !== 'QUOTE_EXPIRED') throw await this.afterVendorError(t, e, 'convert', now);
      }
      // A definite QUOTE_EXPIRED on attempt 1: nothing filled or is filling under this key. One fresh quote, pinned to the same provider.
      let vq: FxQuote;
      try {
        vq = await this.d.port.quote({ from: q.from, to: q.total.currency, markupBps: 0n, provider: attempt.provider });
      } catch (e) {
        throw await this.afterVendorError(t, e, 'quote', now);
      }
      attempt = await this.record(t.id, 2, vq, now);
    }
  }

  /** Closes the conversion on a definite refusal; an outage, an unknown quote or anything unclassified leaves it submitted for a retry on the same attempt. */
  private async afterVendorError(t: Transfer, e: unknown, stage: 'quote' | 'convert', now: Date): Promise<Error> {
    if (e instanceof FxError && e.code !== 'PROVIDER_UNAVAILABLE' && !(stage === 'convert' && e.code === 'UNKNOWN_QUOTE')) {
      await this.void(t, e.code, `vendor rejected: ${e.message}`.slice(0, 200), now);
      return mapFxError(e);
    }
    // A fill may exist or be in flight: the amount stays reserved and the same attempt is replayed, never re-quoted (an unknown quote is not a refusal).
    if (e instanceof FxError) return new DomainError('PROVIDER_UNAVAILABLE', 'Currency conversion is temporarily unavailable; try again with the same key');
    return e as Error;
  }

  private async attempts(transferId: string): Promise<HedgeAttempt[]> {
    const r = await this.d.db.query<{ id: string; attempt: number; provider: string; vendor_quote_id: string | null }>(
      `select a.id, a.attempt, a.provider, r.external_id as vendor_quote_id
         from ops.fx_hedge_attempt a left join ops.external_ref r on r.entity_type = 'fx_hedge_attempt' and r.entity_id = a.id and r.provider = a.provider
        where a.transfer_id = $1 order by a.attempt`,
      [transferId],
    );
    return r.rows.map((x) => {
      if (!x.vendor_quote_id) throw new DomainError('PROVIDER_UNAVAILABLE', 'A hedge attempt has no vendor quote on record', { transferId });
      return { id: x.id, attempt: x.attempt as 1 | 2, provider: x.provider, vendorQuoteId: x.vendor_quote_id };
    });
  }

  /** Records attempt `n` and its vendor quote id in one transaction, then reads it back: another instance's row wins and this vendor quote is dropped unconverted. */
  private async record(transferId: string, n: 1 | 2, vq: FxQuote, now: Date): Promise<HedgeAttempt> {
    const provider = vq.provider ?? this.d.port.provider ?? 'unknown';
    await this.d.db.transaction(async (tx) => {
      const id = uuidv7(now);
      const ins = await tx.query<{ id: string }>(`insert into ops.fx_hedge_attempt (id, transfer_id, attempt, provider, created_at) values ($1, $2, $3, $4, $5) on conflict (transfer_id, attempt) do nothing returning id`, [id, transferId, n, provider, now]);
      if (ins.rows[0]) await tx.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('fx_hedge_attempt', $1, $2, $3)`, [id, provider, vq.quoteId]);
    });
    return (await this.attempts(transferId)).find((a) => a.attempt === n)!;
  }

  /**
   * The sweep (T-0520): fails every conversion still submitted STALE_CONVERSION_MS after it was submitted,
   * when no quote can still be alive for it. No journal posts; a vendor fill that did happen is a gap on
   * fx_position for reconciliation. Idempotent: a failed conversion is not submitted any more.
   */
  async voidStale(now: Date, olderThanMs = STALE_CONVERSION_MS, limit = 100): Promise<Transfer[]> {
    const r = await this.d.db.query<{ id: string }>(`select id from ops.transfer where kind = 'fx' and state = 'submitted' and updated_at <= $1 order by updated_at limit $2`, [new Date(now.getTime() - olderThanMs), limit]);
    const out: Transfer[] = [];
    for (const row of r.rows) {
      const t = await this.d.transfers.get(row.id);
      if (t?.state === 'submitted') out.push(await this.void(t, 'QUOTE_EXPIRED', 'stale conversion: its quote expired', now));
    }
    return out;
  }

  private async void(t: Transfer, code: string, reason: string, now: Date): Promise<Transfer> {
    // A conversion whose settle journal already posted has paid out: it is settled, never failed with its reserve returned.
    const posted = await this.journalIdOf(settleKey(t.idempotencyKey));
    if (posted) return this.d.transfers.apply(t.id, 'settle', now, { journalId: posted });
    await this.unreserve(t);
    return this.d.transfers.apply(t.id, 'fail', now, { failureCode: code, reason });
  }

  /** The quote this member's conversion under `key` spent, if any (the earliest when a defect ever left more than one). */
  private async spentQuoteId(partyId: string, key: string): Promise<string | undefined> {
    return (await this.d.db.query<{ id: string }>(`select id from ops.fx_quote where party_id = $1 and spent_key = $2 order by spent_at, id limit 1`, [partyId, key])).rows[0]?.id;
  }

  /**
   * Spends the quote under the key, once per key across members: the lock is on the key alone (`ops.transfer.idempotency_key` is global),
   * held only for this transaction. Refuses with 409 when the key already names a transfer that is not this member's conversion, or
   * another quote of this member already carries it; a quote spent by another conversion is QUOTE_EXPIRED as before.
   */
  private async claim(partyId: string, quoteId: string, key: string, now: Date): Promise<void> {
    await this.d.db.transaction(async (tx) => {
      await tx.query(`select pg_advisory_xact_lock(hashtextextended('fx-claim:' || $1::text, 0))`, [key]);
      const owner = (await tx.query<{ kind: string; from_party_id: string | null }>(`select kind, from_party_id from ops.transfer where idempotency_key = $1`, [key])).rows[0];
      if (owner && (owner.kind !== 'fx' || owner.from_party_id !== partyId)) throw otherQuote(quoteId);
      const rival = await tx.query(`select 1 from ops.fx_quote where party_id = $1 and spent_key = $2 and id <> $3 limit 1`, [partyId, key, quoteId]);
      if (rival.rowCount > 0) throw otherQuote(quoteId);
      const claimed = await tx.query(`update ops.fx_quote set spent_key = $2, spent_at = coalesce(spent_at, $3) where id = $1 and (spent_key is null or spent_key = $2)`, [quoteId, key, now]);
      if (claimed.rowCount === 0) throw new DomainError('QUOTE_EXPIRED', 'This quote is no longer available; get a fresh one', { quoteId });
    });
  }

  private async journalIdOf(key: string): Promise<string | undefined> {
    return (await this.d.db.query<{ id: string }>(`select id from ledger.journal where idempotency_key = $1`, [key])).rows[0]?.id;
  }

  private async reserve(partyId: string, from: Money, t: Transfer, key: string, now: Date): Promise<void> {
    if (await this.journalIdOf(reserveKey(key))) return;
    const wallet = await this.d.accounts.memberAccount(partyId, 'wallet', from.currency);
    const pending = await this.d.accounts.memberAccount(partyId, 'pending', from.currency);
    await this.d.ledger.post({
      idempotencyKey: reserveKey(key),
      kind: FX_JOURNAL_KIND,
      transferId: t.id,
      effectiveAt: now,
      postings: [
        { accountId: wallet, currency: from.currency, amountMinor: from.minor },
        { accountId: pending, currency: from.currency, amountMinor: -from.minor },
      ],
      metadata: { workflowId: key, reason: 'conversion at the vendor (T-0546)' },
    });
  }

  /** Returns the reserve to the wallet, once (the reversal key is idempotent). Nothing to do when nothing was reserved. */
  private async unreserve(t: Transfer): Promise<void> {
    const id = await this.journalIdOf(reserveKey(t.idempotencyKey));
    if (id) await this.d.ledger.reverse(id, unreserveKey(t.idempotencyKey));
  }

  /** The member's plan's markup, or the default without an active plan. */
  async markupFor(partyId: string): Promise<bigint> {
    const m = await this.d.memberships.forMember(partyId);
    if (!m || m.status !== 'active') return DEFAULT_FX_MARKUP_BPS;
    const plan = await this.d.plans.get(m.planCode, m.planVersion);
    return plan?.fxMarkupBps ?? DEFAULT_FX_MARKUP_BPS;
  }

  /**
   * One journal, balanced per currency: the member's `from` purse pays into the FX position; the FX position
   * pays out the gross in `to` at the club rate, the member's `to` purse receives the total and fee income
   * the markup. The vendor fill (its rate and amount) rides the metadata: the gap between it and the club
   * gross is fx_position's gain or loss, which reconciliation watches against the vendor's statement.
   */
  private async post(partyId: string, q: FxQuote, held: HeldQuote, conversionId: string, vendorRateScaled: bigint, vendorTotal: Money, transferId: string, key: string, now: Date, leg: { provider: string; attempt: number }) {
    const { from, total, markup, markupBps, rateScaled, quoteId } = q;
    // The from side pays out of the reserve (pending), which convert() posted before the vendor was called.
    const walletFrom = await this.d.accounts.memberAccount(partyId, 'pending', from.currency);
    const walletTo = await this.d.accounts.memberAccount(partyId, 'wallet', total.currency);
    const positionFrom = await this.d.accounts.systemAccount('fx_position', from.currency);
    const positionTo = await this.d.accounts.systemAccount('fx_position', total.currency);
    const feeIncome = await this.d.accounts.systemAccount('fee_income', total.currency);
    const gross = add(total, markup);
    return this.d.ledger.post({
      idempotencyKey: settleKey(key),
      kind: FX_JOURNAL_KIND,
      transferId,
      effectiveAt: now,
      postings: [
        { accountId: walletFrom, currency: from.currency, amountMinor: from.minor },
        { accountId: positionFrom, currency: from.currency, amountMinor: -from.minor },
        { accountId: positionTo, currency: total.currency, amountMinor: gross.minor },
        { accountId: walletTo, currency: total.currency, amountMinor: -total.minor },
        { accountId: feeIncome, currency: total.currency, amountMinor: -markup.minor },
      ],
      metadata: {
        fx_markup_bps: Number(markupBps),
        fx_rate_version: held.rateVersion,
        fx_rate_id: held.rateId,
        rateScaled: rateScaled.toString(),
        rate: rateString(rateScaled),
        quoteId,
        conversionId,
        fx_provider: leg.provider,
        fx_hedge_attempt: leg.attempt,
        from: toWire(from),
        total: toWire(total),
        markup: toWire(markup),
        vendor: { rateScaled: vendorRateScaled.toString(), rate: rateString(vendorRateScaled), total: toWire(vendorTotal) },
      },
    });
  }

  /** A replay of a settled conversion, on any instance, answers from its journal. */
  private async settledView(t: Transfer): Promise<FxConversionView> {
    const r = await this.d.db.query<{ metadata: { conversionId: string; quoteId: string; from: ReturnType<typeof toWire>; total: ReturnType<typeof toWire> } }>('select metadata from ledger.journal where idempotency_key = $1', [settleKey(t.idempotencyKey)]);
    const m = r.rows[0]?.metadata;
    if (!m) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This conversion settled without its journal', { transferId: t.id });
    return { conversionId: m.conversionId, quoteId: m.quoteId, from: m.from, total: m.total, status: 'settled' };
  }

  private async quoteById(quoteId: string): Promise<HeldQuote | undefined> {
    return toHeld((await this.d.db.query<QuoteRow>('select * from ops.fx_quote where id = $1', [quoteId])).rows[0]);
  }

  private async quoteByKey(partyId: string, key: string): Promise<HeldQuote | undefined> {
    return toHeld((await this.d.db.query<QuoteRow>('select * from ops.fx_quote where party_id = $1 and idempotency_key = $2', [partyId, key])).rows[0]);
  }
}

function toHeld(r: QuoteRow | undefined): HeldQuote | undefined {
  if (!r) return undefined;
  const quote: FxQuote = {
    quoteId: r.id,
    from: money(BigInt(r.from_minor), r.from_currency),
    to: r.to_currency,
    rateScaled: BigInt(r.rate_scaled),
    markupBps: BigInt(r.markup_bps),
    total: money(BigInt(r.total_minor), r.to_currency),
    markup: money(BigInt(r.markup_minor), r.to_currency),
    expiresAt: new Date(r.expires_at).toISOString(),
  };
  return { partyId: r.party_id, quote, rateId: r.rate_id, rateVersion: r.rate_version, quotedAt: new Date(r.created_at).toISOString(), ...(r.spent_key ? { spentKey: r.spent_key } : {}) };
}

function parse(body: unknown): { from: Money; to: Currency } {
  const b = (body ?? {}) as { from?: unknown; to?: unknown };
  let from: Money;
  try {
    from = fromWire(b.from as { minor: string; currency: string });
  } catch {
    throw new DomainError('VALIDATION_FAILED', 'from must be { minor, currency } in USD or ILS');
  }
  if (from.minor <= 0n) throw new DomainError('VALIDATION_FAILED', 'Amount must be positive');
  if (b.to !== 'USD' && b.to !== 'ILS') throw new DomainError('VALIDATION_FAILED', 'to must be USD or ILS');
  if (b.to === from.currency) throw new DomainError('VALIDATION_FAILED', 'Pick a different currency to convert to');
  return { from, to: b.to };
}

function view(h: HeldQuote): FxQuoteView {
  const q = h.quote;
  return { quoteId: q.quoteId, from: toWire(q.from), total: toWire(q.total), markup: toWire(q.markup), markupBps: Number(q.markupBps), rate: rateString(q.rateScaled), rateVersion: h.rateVersion, quotedAt: h.quotedAt, expiresAt: q.expiresAt };
}

/** The key already names a conversion of another quote, or another operation (T-1234). */
function otherQuote(quoteId: string): DomainError {
  return new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key already names a conversion of another quote', { quoteId });
}

/** A replay of a conversion that already failed answers as the first attempt did. */
function failedConversion(t: Transfer): DomainError {
  if (t.failureCode === 'QUOTE_EXPIRED' || t.failureCode === 'UNKNOWN_QUOTE') return new DomainError('QUOTE_EXPIRED', 'This conversion did not go through; get a fresh quote', { transferId: t.id });
  return new DomainError('VALIDATION_FAILED', 'This conversion did not go through', { transferId: t.id, failureCode: t.failureCode });
}

function mapFxError(e: unknown): Error {
  if (e instanceof FxError) {
    if (e.code === 'PROVIDER_UNAVAILABLE') return new DomainError('PROVIDER_UNAVAILABLE', 'Currency conversion is temporarily unavailable; try again with the same key');
    if (e.code === 'QUOTE_EXPIRED' || e.code === 'UNKNOWN_QUOTE') return new DomainError('QUOTE_EXPIRED', 'This quote is no longer available; get a fresh one');
    if (e.code === 'UNSUPPORTED_PAIR' || e.code === 'VALIDATION_FAILED') return new DomainError('VALIDATION_FAILED', e.message);
  }
  return e as Error;
}

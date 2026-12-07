// PerDiemReportService (T-1226, REQ-WAL-008, REQ-WAL-009, REQ-CRD-005, ADR-019 decision 2, O3 option (ii)): one UTC month of a per-diem
// account as the BANK reports it, for the enrolment's member and for its funder, behind `wallet.perDiem`. Service only (the route is
// T-1227). Reads the bank and writes nothing: the balance shown is the vendor's, never a figure of ours.
//
// `monthly(partyId, enrolmentId, month)`, in this order, each step before any later one and the vendor call last:
//   1. the flag `wallet.perDiem` and a binding that passes `isMemberAccountPort`: else FEATURE_OFF, no vendor call;
//   2. `month` is `YYYY-MM`, not after the current UTC month: else 422 VALIDATION_FAILED, no vendor call;
//   3. who: the enrolment's member (`verified` or `active`) sees everything; its funder sees the same WITHOUT `memo` (REQ-WAL-009: a funder
//      never sees P2P notes or counterparties). Anyone else, an unknown enrolment and an enrolment with no per-diem account answer the same
//      NOT_FOUND, so existence is never leaked. A funder is held to the same enrolment status as the member (fail closed);
//   4. `port.account` and `port.transactions` over `[first instant of the month, first instant of the next)`.
// The memo is the vendor's untrusted text: passed through as data, never interpreted. No transaction, payment or account ref, name, phone
// or email is ever returned. Errors: UNKNOWN_ACCOUNT is NOT_FOUND, PROVIDER_UNAVAILABLE is 503; no new code. Nothing here logs.
import { DomainError, money, type Money } from '@zuz/domain';
import { isMemberAccountPort, MemberAccountError, type MemberAccountPort, type MemberAccountStatus } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import { PER_DIEM_FLAG, perDiemAccountOf } from './member-accounts.ts';

/** At most this many rows are answered; a longer month sets `truncated` and the totals still cover every row read. */
export const REPORT_ROW_LIMIT = 500;

export interface PerDiemReportDeps {
  db: Database;
  flags: FeatureFlags;
  /** The funding binding, checked with `isMemberAccountPort`. */
  port: unknown;
  /** The ops.external_ref provider name of the per-diem binding. */
  provider: string;
  /** The current instant; a test passes a fixed one. */
  now?: () => Date;
}

export interface PerDiemReportRow {
  kind: 'credit' | 'debit';
  amount: Money;
  /** ISO 8601 UTC. */
  postedAt: string;
  /** The vendor's untrusted text. Absent for a funder. */
  memo?: string;
}

export interface PerDiemReport {
  month: string;
  account: { status: MemberAccountStatus; balance: Money; available: Money };
  totals: { in: Money; out: Money; count: number };
  rows: PerDiemReportRow[];
  truncated?: true;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

export class PerDiemReportService {
  private readonly d: PerDiemReportDeps;
  constructor(deps: PerDiemReportDeps) {
    this.d = deps;
  }

  async monthly(partyId: string, enrolmentId: string, month: string): Promise<PerDiemReport> {
    const { db, provider } = this.d;
    const port = this.d.port;
    if (!(await this.d.flags.isOn(PER_DIEM_FLAG)) || !isMemberAccountPort(port)) throw new DomainError('FEATURE_OFF', 'Per-diem accounts are not enabled yet');

    const m = typeof month === 'string' ? MONTH.exec(month) : null;
    if (!m) throw new DomainError('VALIDATION_FAILED', 'month must be YYYY-MM');
    const year = Number(m[1]);
    const index = Number(m[2]) - 1;
    const now = (this.d.now ?? (() => new Date()))();
    if (year * 12 + index > now.getUTCFullYear() * 12 + now.getUTCMonth()) throw new DomainError('VALIDATION_FAILED', 'month is in the future');
    const from = new Date(Date.UTC(year, index, 1));
    const to = new Date(Date.UTC(year, index + 1, 1));

    if (typeof enrolmentId !== 'string' || !UUID.test(enrolmentId)) throw notFound();
    const e = (await db.query<{ member_party_id: string | null; funder_party_id: string | null; status: string }>('select member_party_id, funder_party_id, status from org.member where id = $1', [enrolmentId])).rows[0];
    const isMember = !!e && e.member_party_id === partyId;
    const isFunder = !!e && !isMember && e.funder_party_id === partyId;
    if (!e || !(isMember || isFunder) || (e.status !== 'verified' && e.status !== 'active')) throw notFound();
    const accountRef = await perDiemAccountOf(db, enrolmentId, provider);
    if (!accountRef) throw notFound();

    try {
      return await this.read(port, accountRef, month, from, to, isMember);
    } catch (err) {
      throw err instanceof DomainError ? err : mapPortError(err);
    }
  }

  private async read(port: MemberAccountPort, accountRef: string, month: string, from: Date, to: Date, withMemo: boolean): Promise<PerDiemReport> {
    const view = await port.account(accountRef);
    if (!isUsd(view.balance) || !isUsd(view.available)) throw unusable();
    const lo = from.getTime();
    const hi = to.getTime();
    let inMinor = 0n;
    let outMinor = 0n;
    let count = 0;
    const read: { kind: 'credit' | 'debit'; amount: Money; postedAt: string; memo: string; t: number }[] = [];
    for await (const t of port.transactions({ accountRef, from: from.toISOString(), to: to.toISOString() })) {
      const at = Date.parse(t.postedAt);
      if (Number.isNaN(at) || at < lo || at >= hi) continue; // never trust the vendor with the month's edges
      if (!isUsd(t.amount)) throw unusable(); // totals are USD: a row of any other currency is never summed into them
      if (t.kind === 'credit') inMinor += t.amount.minor;
      else outMinor += t.amount.minor;
      count += 1;
      read.push({ kind: t.kind, amount: t.amount, postedAt: new Date(at).toISOString(), memo: t.memo, t: at });
    }
    // The port lists newest last; newest first here, and rows posted in the same instant keep the reverse of the vendor's order.
    const newest = read.reverse().sort((a, b) => b.t - a.t);
    const rows = newest.slice(0, REPORT_ROW_LIMIT).map((r): PerDiemReportRow => ({ kind: r.kind, amount: r.amount, postedAt: r.postedAt, ...(withMemo ? { memo: r.memo } : {}) }));
    return {
      month,
      account: { status: view.status, balance: view.balance, available: view.available },
      totals: { in: money(inMinor, 'USD'), out: money(outMinor, 'USD'), count },
      rows,
      ...(newest.length > REPORT_ROW_LIMIT ? { truncated: true as const } : {}),
    };
  }
}

const isUsd = (m: Money | undefined): boolean => !!m && (m.currency as string) === 'USD' && typeof m.minor === 'bigint';
const unusable = (): DomainError => new DomainError('PROVIDER_UNAVAILABLE', 'Per-diem accounts are unavailable right now. Please try again later.');
const notFound = (): DomainError => new DomainError('NOT_FOUND', 'Per-diem account not found');

/** The mapping recorded in `member-account.ts` (T-1159); fixed text, never the vendor's words. */
function mapPortError(e: unknown): unknown {
  if (!(e instanceof MemberAccountError)) return e;
  if (e.code === 'UNKNOWN_ACCOUNT') return notFound();
  return unusable();
}

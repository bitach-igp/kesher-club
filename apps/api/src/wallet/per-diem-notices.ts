// PerDiemNotices (T-1223, REQ-NOT-001, REQ-CRD-005, ADR-019 decision 2, R4's backfill half): one money SMS per posted row of a student's
// per-diem account, read from the bank's listing, behind `wallet.perDiem`. The sweep BODY only; the worker job is T-1224 and the
// real-time card authorizations are T-1225. It reads what the bank reports and posts NO journal and writes NO ops.transfer.
//
// `sweep(now)`: flag off or no port answers all zeros with NO vendor call. Else the accounts are the `perdiem_account` refs under
// `provider` whose `org.member` row is verified or active and has a party, in pages of 200 by entity_id. For each row of the lookback window,
// h = sha256("{provider}:{transactionRef}"). A marker of kind `perdiem_txn_notice` with claim h means done. Otherwise: send (key
// `perdiem-txn:{h}`), THEN putMarker. A crash between them is a replay the notify key absorbs, never a lost notice; a row already marked is
// never sent. LIMIT: "never two" holds within ONE process only. The notify key is deduped by each adapter's in-memory IdempotencyStore, so a
// crash between the send and the marker, or two worker replicas (or overlapping runs), can send a row twice. T-1224 must run this job on a
// single worker with no overlapping runs until a durable key store or a claim-before-send exists (owner decision pending). Two sweeps in one
// process (one adapter) send once and the marker claim lets one of them count it.
// The SMS carries the amount and currency only (the pattern of P2pSendService.notify): never the memo (untrusted, may name a person), a ref,
// a name or a balance. The marker's claim is the hash and its value the enrolment id: no phone, name or vendor ref is stored. A member with
// no phone is marked and skipped; an opt-out or a channel refusal ('suppressed') and a delivery reported `failed` (a bounced or unsubscribed
// recipient: permanent, adapters cache it per key) are answers, so they are marked (a failed one is still counted as failed). A quiet-hours
// deferral is NOT marked: NotifyService holds deferred messages in memory and nothing flushes them, so a later sweep (the 48h lookback
// covers quiet hours) sends the row. A thrown notify error leaves the row unmarked for the next run. Errors never carry a ref or phone: a failed
// listing or send is counted, never kept.
import { createHash } from 'node:crypto';
import { isMemberAccountPort, type MemberAccountPort, type MemberAccountTransaction, type NotifyService } from '@zuz/ports';
import type { IdentityRepository } from '../auth/repository.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import { findByClaim, putMarker } from '../ops/workflow-marker.ts';
import { PER_DIEM_FLAG, PERDIEM_ACCOUNT_REF } from './member-accounts.ts';

export const NOTICE_MARKER_KIND = 'perdiem_txn_notice';
export const DEBIT_TEMPLATE = 'wallet.perdiem.debit';
export const CREDIT_TEMPLATE = 'wallet.perdiem.credit';
export const DEFAULT_LOOKBACK_MS = 48 * 3_600_000;
const PAGE = 200;

export interface PerDiemNoticesDeps {
  db: Database;
  flags: FeatureFlags;
  port: MemberAccountPort | undefined;
  /** The ops.external_ref provider name of the per-diem binding. */
  provider: string;
  identity: Pick<IdentityRepository, 'findUser'>;
  notify: Pick<NotifyService, 'send'>;
  lookbackMs?: number;
}

export interface PerDiemNoticeSweep {
  /** Rows read from the listings. */
  scanned: number;
  /** Notices delivered by the run that wrote the marker. */
  sent: number;
  /** Accounts skipped this run because the listing failed (PROVIDER_UNAVAILABLE or any other refusal). */
  unavailable: number;
  /** The error codes (never messages) of those listing failures, so a persistent bug shows; `UNKNOWN` for an error with no code. */
  unavailableCodes: Record<string, number>;
  /** Rows held back by quiet hours this run, left unmarked for a later sweep. */
  deferred: number;
  /** Rows left unmarked for the next run because the notice could not be sent. */
  failed: number;
}

/** The hex SHA-256 of `{provider}:{transactionRef}`: the notice's claim and the base of its notify key. */
export const noticeHash = (provider: string, transactionRef: string): string => createHash('sha256').update(`${provider}:${transactionRef}`).digest('hex');
export const noticeKey = (h: string): string => `perdiem-txn:${h}`;

/** A name-based UUID from the hash: its first 32 hex digits, version nibble 8, variant bits 10. */
export function noticeSubjectId(h: string): string {
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export class PerDiemNotices {
  private readonly d: PerDiemNoticesDeps;
  constructor(deps: PerDiemNoticesDeps) {
    this.d = deps;
  }

  async sweep(now: Date): Promise<PerDiemNoticeSweep> {
    const out: PerDiemNoticeSweep = { scanned: 0, sent: 0, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0 };
    const port = this.d.port;
    if (!(await this.d.flags.isOn(PER_DIEM_FLAG)) || !isMemberAccountPort(port)) return out;
    const from = new Date(now.getTime() - (this.d.lookbackMs ?? DEFAULT_LOOKBACK_MS)).toISOString();
    const to = now.toISOString();

    let after = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const page = await this.d.db.query<{ entity_id: string; external_id: string; member_party_id: string }>(
        `select r.entity_id, r.external_id, m.member_party_id from ops.external_ref r join org.member m on m.id = r.entity_id
         where r.entity_type = $1 and r.provider = $2 and m.status in ('verified', 'active') and m.member_party_id is not null and r.entity_id > $3
         order by r.entity_id limit ${PAGE}`,
        [PERDIEM_ACCOUNT_REF, this.d.provider, after],
      );
      for (const a of page.rows) await this.account(port, a.entity_id, a.external_id, a.member_party_id, from, to, out);
      if (page.rows.length < PAGE) return out;
      after = page.rows[page.rows.length - 1]!.entity_id;
    }
  }

  private async account(port: MemberAccountPort, enrolmentId: string, accountRef: string, partyId: string, from: string, to: string, out: PerDiemNoticeSweep): Promise<void> {
    const rows: MemberAccountTransaction[] = [];
    try {
      for await (const row of port.transactions({ accountRef, from, to })) rows.push(row);
    } catch (e) {
      // This account only; the others go on. Only the error's code is kept, never its message (it may carry a ref).
      const code = typeof (e as { code?: unknown } | null)?.code === 'string' ? (e as { code: string }).code : 'UNKNOWN';
      out.unavailable += 1;
      out.unavailableCodes[code] = (out.unavailableCodes[code] ?? 0) + 1;
      return;
    }
    out.scanned += rows.length;

    let phone: string | undefined | null = null; // null: not looked up yet
    for (const row of rows) {
      const h = noticeHash(this.d.provider, row.transactionRef);
      if ((await findByClaim(this.d.db, NOTICE_MARKER_KIND, h)) !== undefined) continue;
      if (phone === null) phone = (await this.d.identity.findUser(partyId))?.phone;
      let delivered = false;
      if (phone) {
        try {
          const o = await this.d.notify.send(
            partyId,
            { channel: 'sms', to: phone, template: row.kind === 'debit' ? DEBIT_TEMPLATE : CREDIT_TEMPLATE, locale: 'en', data: { amount: row.amount.minor.toString(), currency: row.amount.currency }, category: 'money' },
            noticeKey(h),
          );
          if (o.action === 'deferred') {
            out.deferred += 1;
            continue;
          }
          if (o.action === 'sent' && o.delivery.status === 'failed') out.failed += 1; // permanent: marked below
          else delivered = o.action === 'sent';
        } catch {
          out.failed += 1;
          continue;
        }
      }
      const won = await putMarker(this.d.db, { kind: NOTICE_MARKER_KIND, subjectId: noticeSubjectId(h), value: enrolmentId, claim: h });
      if (won && delivered) out.sent += 1;
    }
  }
}

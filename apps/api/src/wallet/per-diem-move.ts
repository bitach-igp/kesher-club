// The per-diem move workflow (T-1163, REQ-PAY-001, ADR-019 consequence (b), R3): one student-to-student move is TWO legs through the
// institution's home account, composed here and never by the port (T-1159 refuses a one-call member-to-member move):
//   `{id}:out`  the sender's per-diem to the home account            (ops.transfer, kind p2p, fromPartyId = the sender)
//   `{id}:in`   the home account to the recipient's per-diem          (toPartyId = the recipient)
//   `{id}:undo` the compensating leg, the home account back to the sender (toPartyId = the sender), only when `in` was rejected
// Every leg is an `ops.transfer` driven through TransferService (create, submit, then settle or fail; a rejected compensation is held for
// staff) whose idempotency key is `{id}:{leg}`, and that same string is the port key and the memo, so a replay finds its own work and the
// bank's read-back can match the payment. A replay re-runs the same steps: a settled or failed leg is read from its row and makes NO port
// call; a leg left `submitted` asks the port again under the same key (or `moveStatus` once a payment ref is stored).
// This workflow posts NO ledger journal: Zuz's journal follows the bank and never leads it (P2, a later card). Nothing binds or hosts it
// here, and it is off behind `p2p.enabled` AND `wallet.perDiem`, so building it moves no money.
//
// The guard, in order, each step before any row or port call: the workflow id (ASCII, 5 to 120 characters); both flags and a binding that
// passes `isMemberAccountPort` (FEATURE_OFF); the amount (positive USD, `bigint`, within the port's cent range); two different enrolments;
// both enrolments (`org.member`, a party and verified or active, else NOT_FOUND); each side's stored per-diem account and each institution's
// home (none is FEATURE_OFF); one home for both (else 422 VALIDATION_FAILED); two different accounts. A replay whose input differs from the
// stored legs is IDEMPOTENCY_CONFLICT.
// Outcomes: `settled` (both legs), `pending` (a leg is pending at the bank: `waitingOn` names it, nothing later has started), `failed` (the
// recipient's leg was rejected and the compensation settled: the sender is whole), `stuck` (the compensation was rejected: the money stays in
// the home account, the transfer is `pending_hold` and ONE `per_diem_move_stuck` case is open for a person). Errors: a first leg rejected
// INSUFFICIENT_FUNDS is 422 INSUFFICIENT_FUNDS; rejected ACCOUNT_FROZEN or ACCOUNT_CLOSED is FEATURE_OFF naming the status ONLY when `account`
// confirms the student's account has that status (the adapter reads a rejected checking account the same way, T-1161), otherwise the leg is
// failed, a case is opened and the caller gets PROVIDER_UNAVAILABLE (a retry goes under a new workflow id); PROVIDER_UNAVAILABLE leaves the leg
// `submitted` for the replay and is 503, and after `stuckAfterMs` of that, or on any port error that a retry cannot cure, the same case is opened.
// No name, mobile, email, vendor ref or account id is in a memo, error, case payload or log line.
import { createHash } from 'node:crypto';
import { DomainError, type Money } from '@zuz/domain';
import { isMemberAccountPort, MemberAccountError, type MemberAccountPort, type MoveRejection } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { linkRef, refOf } from '../ops/external-ref.ts';
import { openCase } from '../ops/cases.ts';
import type { Transfer, TransferService } from '../transfers/service.ts';
import type { TransferEvent } from '../transfers/state-machine.ts';
import { PER_DIEM_FLAG, perDiemAccountOf } from './member-accounts.ts';

export const MOVE_FLAG = 'p2p.enabled';
export const STUCK_CASE = 'per_diem_move_stuck';
export const PAYMENT_REF = 'perdiem_payment';
export const MAX_WORKFLOW_ID = 120;
const MIN_WORKFLOW_ID = 5;
const MAX_MEMO = 80;
const DEFAULT_STUCK_AFTER_MS = 24 * 60 * 60 * 1000;
const MAX_CENTS = BigInt(Number.MAX_SAFE_INTEGER);

export type MoveLeg = 'out' | 'in' | 'undo';
export const legKey = (workflowId: string, leg: MoveLeg): string => `${workflowId}:${leg}`;
export const stuckCaseKey = (workflowId: string): string => `per-diem-move:${workflowId}`;

/** The workflow id in the memo (the read-back matches on it); a long id is replaced by its digest so the memo stays within 80 characters. */
export function legMemo(workflowId: string, leg: MoveLeg): string {
  const full = `${workflowId}:${leg}`;
  return full.length <= MAX_MEMO ? full : `pd-${createHash('sha256').update(workflowId).digest('hex').slice(0, 48)}:${leg}`;
}

export interface PerDiemMoveDeps {
  db: Database;
  flags: FeatureFlags;
  transfers: TransferService;
  /** The funding binding, checked with `isMemberAccountPort`. */
  port: MemberAccountPort | undefined;
  /** The ops.external_ref provider name of the per-diem binding. */
  provider: string;
  /** `perDiemHome(...)` (T-1220): `h:<chapterId>` or `undefined`. */
  homeOf: (institutionId: string, client?: SqlClient) => Promise<string | undefined>;
  /** How long a leg may answer PROVIDER_UNAVAILABLE before a person is asked (default 24 hours). */
  stuckAfterMs?: number;
}

export interface PerDiemMoveInput {
  workflowId: string;
  senderEnrolmentId: string;
  recipientEnrolmentId: string;
  amount: Money;
}

export interface PerDiemMoveOutcome {
  status: 'settled' | 'pending' | 'failed' | 'stuck';
  /** With `pending`: the leg that waits at the bank. */
  waitingOn?: MoveLeg;
  /** The ids of the legs that exist. */
  transfers: { out: string; in?: string; undo?: string };
}

type LegResult =
  | { state: 'settled'; transfer: Transfer }
  | { state: 'pending'; transfer: Transfer }
  | { state: 'held'; transfer: Transfer }
  | { state: 'rejected'; transfer: Transfer; reason: string };

interface Side {
  enrolmentId: string;
  partyId: string;
  accountRef: string;
  homeRef: string;
}

const UNVERIFIED = 'REJECTED_UNVERIFIED';

export async function runPerDiemMove(deps: PerDiemMoveDeps, input: PerDiemMoveInput, now: Date): Promise<PerDiemMoveOutcome> {
  const { workflowId, amount } = input;
  if (typeof workflowId !== 'string' || workflowId.length < MIN_WORKFLOW_ID || workflowId.length > MAX_WORKFLOW_ID || !/^[A-Za-z0-9._:-]+$/.test(workflowId)) {
    throw new DomainError('VALIDATION_FAILED', 'The workflow id must be 5 to 120 letters, digits or . _ : -');
  }
  const port = deps.port;
  if (!(await deps.flags.isOn(MOVE_FLAG)) || !(await deps.flags.isOn(PER_DIEM_FLAG)) || !isMemberAccountPort(port)) throw new DomainError('FEATURE_OFF', 'Per-diem moves are not enabled yet');
  if (typeof amount?.minor !== 'bigint' || amount.currency !== 'USD' || amount.minor <= 0n || amount.minor > MAX_CENTS) throw new DomainError('VALIDATION_FAILED', 'The amount must be a positive USD amount');
  if (input.senderEnrolmentId === input.recipientEnrolmentId) throw new DomainError('VALIDATION_FAILED', 'A per-diem cannot send to itself');

  const sender = await resolve(deps, input.senderEnrolmentId);
  const recipient = await resolve(deps, input.recipientEnrolmentId);
  if (sender.homeRef !== recipient.homeRef) throw new DomainError('VALIDATION_FAILED', 'Both per-diems must be in the same home');
  if (sender.accountRef === recipient.accountRef) throw new DomainError('VALIDATION_FAILED', 'A per-diem cannot send to itself');
  const home = sender.homeRef;

  const run = new Runner(deps, port, workflowId, amount, now);

  // Leg 1: the sender's per-diem to the home account. Bank first: nothing else starts until it is sent.
  const out = await run.leg('out', { fromPartyId: sender.partyId, fromRef: sender.accountRef, toRef: home }, (reason) => run.explainFirstRejection(reason, sender.accountRef));
  if (out.state === 'rejected') throw await run.firstLegError(out.reason);
  if (out.state === 'pending') return run.outcome('pending', out.transfer.id, 'out');
  if (out.state === 'held') throw new DomainError('IDEMPOTENCY_CONFLICT', 'This move is already held for staff');

  // Leg 2: the home account to the recipient's per-diem.
  const inn = await run.leg('in', { toPartyId: recipient.partyId, fromRef: home, toRef: recipient.accountRef });
  if (inn.state === 'settled') return run.outcome('settled', out.transfer.id, undefined, inn.transfer.id);
  if (inn.state === 'pending') return run.outcome('pending', out.transfer.id, 'in', inn.transfer.id);
  if (inn.state === 'held') throw new DomainError('IDEMPOTENCY_CONFLICT', 'This move is already held for staff');

  // The recipient's leg was rejected: the money sits in the home account, so it goes back to the sender, never half done.
  const undo = await run.leg('undo', { toPartyId: sender.partyId, fromRef: home, toRef: sender.accountRef }, undefined, true);
  if (undo.state === 'settled') return run.outcome('failed', out.transfer.id, undefined, inn.transfer.id, undo.transfer.id);
  if (undo.state === 'pending') return run.outcome('pending', out.transfer.id, 'undo', inn.transfer.id, undo.transfer.id);
  await run.openStuckCase('compensation_rejected', 'undo', [out.transfer.id, inn.transfer.id, undo.transfer.id]);
  return run.outcome('stuck', out.transfer.id, undefined, inn.transfer.id, undo.transfer.id);
}

async function resolve(deps: PerDiemMoveDeps, enrolmentId: string): Promise<Side> {
  const m = (await deps.db.query<{ institution_id: string; member_party_id: string | null; status: string }>('select institution_id, member_party_id, status from org.member where id = $1', [enrolmentId])).rows[0];
  if (!m || !m.member_party_id || (m.status !== 'verified' && m.status !== 'active')) throw new DomainError('NOT_FOUND', 'Enrolment not found');
  const accountRef = await perDiemAccountOf(deps.db, enrolmentId, deps.provider);
  if (!accountRef) throw new DomainError('FEATURE_OFF', 'Per-diem accounts are not available for this member yet');
  const homeRef = await deps.homeOf(m.institution_id);
  if (!homeRef) throw new DomainError('FEATURE_OFF', 'Per-diem accounts are not available for this institution yet');
  return { enrolmentId, partyId: m.member_party_id, accountRef, homeRef };
}

interface LegSpec {
  fromPartyId?: string | undefined;
  toPartyId?: string | undefined;
  fromRef: string;
  toRef: string;
}

class Runner {
  private readonly d: PerDiemMoveDeps;
  private readonly port: MemberAccountPort;
  private readonly workflowId: string;
  private readonly amount: Money;
  private readonly now: Date;
  constructor(d: PerDiemMoveDeps, port: MemberAccountPort, workflowId: string, amount: Money, now: Date) {
    this.d = d;
    this.port = port;
    this.workflowId = workflowId;
    this.amount = amount;
    this.now = now;
  }

  outcome(status: PerDiemMoveOutcome['status'], out: string, waitingOn?: MoveLeg, inn?: string, undo?: string): PerDiemMoveOutcome {
    return { status, ...(waitingOn ? { waitingOn } : {}), transfers: { out, ...(inn ? { in: inn } : {}), ...(undo ? { undo } : {}) } };
  }

  /** Drives one leg as far as the bank lets it go. `refine` turns a first rejection into the failure code stored with the transfer. */
  async leg(leg: MoveLeg, spec: LegSpec, refine?: (reason: MoveRejection) => Promise<string>, holdOnRejection = false): Promise<LegResult> {
    const { transfers, provider, db } = this.d;
    const port = this.port;
    const key = legKey(this.workflowId, leg);
    let t = await transfers.create({ idempotencyKey: key, kind: 'p2p', ...(spec.fromPartyId ? { fromPartyId: spec.fromPartyId } : {}), ...(spec.toPartyId ? { toPartyId: spec.toPartyId } : {}), amount: this.amount }, this.now);
    if (t.amount.minor !== this.amount.minor || t.amount.currency !== this.amount.currency || t.fromPartyId !== spec.fromPartyId || t.toPartyId !== spec.toPartyId) {
      throw new DomainError('IDEMPOTENCY_CONFLICT', 'This workflow id was used with different input');
    }
    if (t.state === 'settled') return { state: 'settled', transfer: t };
    if (t.state === 'failed') return { state: 'rejected', transfer: t, reason: t.failureCode ?? UNVERIFIED };
    if (t.state === 'pending_hold') return { state: 'held', transfer: t };
    if (t.state === 'created') t = await this.advance(t, 'submit');
    if (t.state !== 'submitted') throw new DomainError('IDEMPOTENCY_CONFLICT', 'This move is in a state that cannot continue');

    let status: 'sent' | 'pending' | 'rejected';
    let reason: MoveRejection | undefined;
    try {
      const paymentRef = await refOf(db, PAYMENT_REF, t.id, provider);
      if (paymentRef) {
        const v = await port.moveStatus(paymentRef);
        status = v.status;
        reason = v.reason;
      } else {
        const r = await port.move({ fromRef: spec.fromRef, toRef: spec.toRef, amount: this.amount, memo: legMemo(this.workflowId, leg) }, key);
        if (r.status === 'rejected') {
          status = 'rejected';
          reason = r.reason;
        } else {
          status = r.status;
          if (r.status === 'pending') await linkRef(db, { entityType: PAYMENT_REF, entityId: t.id, provider, externalId: r.paymentRef });
          // A `sent` answer needs no stored ref: the leg settles in this very call, and a crash before it replays the same key.
        }
      }
    } catch (e) {
      throw await this.portError(e, leg, t);
    }

    if (status === 'sent') return { state: 'settled', transfer: await this.advance(t, 'settle') };
    if (status === 'pending') return { state: 'pending', transfer: t };
    const code = reason && refine ? await refine(reason) : (reason ?? UNVERIFIED);
    if (holdOnRejection) return { state: 'held', transfer: await this.advance(t, 'hold', { failureCode: code, reason: 'compensating leg rejected' }) };
    return { state: 'rejected', transfer: await this.advance(t, 'fail', { failureCode: code, reason: 'rejected by the bank' }), reason: code };
  }

  /** `ACCOUNT_FROZEN` and `ACCOUNT_CLOSED` are the student's only when the account says so (the adapter cannot tell it from the checking account). */
  async explainFirstRejection(reason: MoveRejection, accountRef: string): Promise<string> {
    if (reason === 'INSUFFICIENT_FUNDS') return reason;
    try {
      const v = await this.port.account(accountRef);
      if (v.status === 'frozen') return 'ACCOUNT_FROZEN';
      if (v.status === 'closed') return 'ACCOUNT_CLOSED';
    } catch {
      // Unreadable is unconfirmed: the student is told nothing about their account.
    }
    return UNVERIFIED;
  }

  async firstLegError(code: string): Promise<DomainError> {
    if (code === 'INSUFFICIENT_FUNDS') return new DomainError('INSUFFICIENT_FUNDS', 'There is not enough money in the per-diem account');
    if (code === 'ACCOUNT_FROZEN') return new DomainError('FEATURE_OFF', 'Your per-diem account is frozen');
    if (code === 'ACCOUNT_CLOSED') return new DomainError('FEATURE_OFF', 'Your per-diem account is closed');
    const out = await this.d.transfers.byKey(legKey(this.workflowId, 'out'));
    await this.openStuckCase('rejection_unexplained', 'out', out ? [out.id] : []);
    return new DomainError('PROVIDER_UNAVAILABLE', 'The move could not be completed right now. Please try again later.');
  }

  async openStuckCase(why: string, leg: MoveLeg, transferIds: string[]): Promise<void> {
    await openCase(this.d.db, {
      kind: STUCK_CASE,
      dedupeKey: stuckCaseKey(this.workflowId),
      severity: 'high',
      payload: { workflowId: this.workflowId, why, leg, transferIds, amount: { minor: this.amount.minor.toString(), currency: this.amount.currency } },
      now: this.now,
    });
  }

  /** The leg stays as it is; the replay (or a person) goes on from there. */
  private async portError(e: unknown, leg: MoveLeg, t: Transfer): Promise<unknown> {
    if (!(e instanceof MemberAccountError)) return e;
    if (e.code === 'PROVIDER_UNAVAILABLE') {
      if (this.now.getTime() - new Date(t.createdAt).getTime() >= (this.d.stuckAfterMs ?? DEFAULT_STUCK_AFTER_MS)) await this.openStuckCase('provider_unavailable', leg, [t.id]);
      return new DomainError('PROVIDER_UNAVAILABLE', 'Per-diem moves are unavailable right now. Please try again later.');
    }
    // A key the bank will not answer, or an input it refuses: no retry under a new key without a person reading the vendor first.
    await this.openStuckCase('port_refused', leg, [t.id]);
    if (e.code === 'VALIDATION_FAILED') return new DomainError('VALIDATION_FAILED', 'The move was not accepted');
    if (e.code === 'UNKNOWN_ACCOUNT') return new DomainError('NOT_FOUND', 'Per-diem account not found');
    return new DomainError('IDEMPOTENCY_CONFLICT', 'The move could not be completed for this workflow id');
  }

  /** One event; if another process moved the row first, the row as it now is. */
  private async advance(t: Transfer, event: TransferEvent, extra: { failureCode?: string; reason?: string } = {}): Promise<Transfer> {
    try {
      return await this.d.transfers.apply(t.id, event, this.now, extra);
    } catch (e) {
      if (e instanceof DomainError && e.code === 'IDEMPOTENCY_CONFLICT') {
        const cur = await this.d.transfers.get(t.id);
        if (cur && cur.state !== t.state) return cur;
      }
      throw e;
    }
  }
}

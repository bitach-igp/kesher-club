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
// RESUME FIRST: once `{id}:out` exists the workflow is running, and a replay finishes it (completes `in`, or runs `undo`) from the stored legs
// WITHOUT the admission guards: a flag turned off, a student withdrawn, an unlinked account or a missing home after the first leg must never
// strand the sender's money in the home account. Every leg carries `pdm1:{senderEnrolmentId}:{recipientEnrolmentId}` in the transfer note (internal
// ids only), compared with the input on every replay (a different recipient, amount or kind is IDEMPOTENCY_CONFLICT). If a resume needs a ref that
// is gone, the stuck case is opened and the caller gets FEATURE_OFF. A leg that staff released, cancelled or reversed answers `stuck` (a person owns it).
// THE CLAIM: the read of the stored payment ref, the port call and the write of the ref run in ONE transaction that first takes
// `pg_advisory_xact_lock` on the leg key (the T-1162 pattern; the transfer rows are not locked, because TransferService uses its own connection), so
// two processes never both call `move` with no stored ref. The ref is stored for `sent` too, so a crash between the port answer and the settle is
// recovered by `moveStatus`. PGlite runs one transaction at a time, so the lock is proven only on real Postgres (desktop apply).
// Under the claim the leg's row is re-read first (not `submitted`: nobody is called), and a bank rejection is recorded in the same transaction
// (`perdiem_rejection` workflow marker, not an external ref), so a waiter or a replay after a crash before `fail` never asks the bank again. `out` still `created` means nothing was
// sent: it is a new move and every guard applies. The note also carries a digest of the home (`:h=`, no vendor id); a resume that would pay from
// another home, or whose member row is gone or has no party, opens the stuck case (`home_changed`, `cannot_resume`) and pays nothing.
// No name, mobile, email, vendor ref or account id is in a memo, error, case payload or log line.
import { createHash } from 'node:crypto';
import { DomainError, type Money } from '@zuz/domain';
import { isMemberAccountPort, MemberAccountError, type MemberAccountPort, type MoveRejection } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { linkRef, refOf } from '../ops/external-ref.ts';
import { openCase } from '../ops/cases.ts';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';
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
  partyId: string;
  accountRef: string | undefined;
  homeRef: string | undefined;
}

const UNVERIFIED = 'REJECTED_UNVERIFIED';
const NOTE_PREFIX = 'pdm1:';
const HOME_TAG = ':h=';
export const REJECTION_MARKER = 'perdiem_rejection';
/** A digest of the home ref: the note holds no vendor id. */
const homeTag = (home: string | undefined): string => createHash('sha256').update(home ?? 'none').digest('hex').slice(0, 16);

export async function runPerDiemMove(deps: PerDiemMoveDeps, input: PerDiemMoveInput, now: Date): Promise<PerDiemMoveOutcome> {
  const { workflowId, amount } = input;
  if (typeof workflowId !== 'string' || workflowId.length < MIN_WORKFLOW_ID || workflowId.length > MAX_WORKFLOW_ID || !/^[A-Za-z0-9._:-]+$/.test(workflowId)) {
    throw new DomainError('VALIDATION_FAILED', 'The workflow id must be 5 to 120 letters, digits or . _ : -');
  }
  if (typeof amount?.minor !== 'bigint' || amount.currency !== 'USD' || amount.minor <= 0n || amount.minor > MAX_CENTS) throw new DomainError('VALIDATION_FAILED', 'The amount must be a positive USD amount');
  if (input.senderEnrolmentId === input.recipientEnrolmentId) throw new DomainError('VALIDATION_FAILED', 'A per-diem cannot send to itself');

  const existing = await deps.transfers.byKey(legKey(workflowId, 'out'));
  // Money may have moved once `out` left `created`; until then it is a new move and every admission guard applies (the kill-switch included).
  const running = existing !== undefined && existing.state !== 'created';
  const port = isMemberAccountPort(deps.port) ? deps.port : undefined;
  const base = `${NOTE_PREFIX}${input.senderEnrolmentId}:${input.recipientEnrolmentId}`;
  let sender: Side;
  let recipient: Side;
  let run: Runner;
  let storedHome: string | undefined;
  if (!running) {
    if (!(await deps.flags.isOn(MOVE_FLAG)) || !(await deps.flags.isOn(PER_DIEM_FLAG)) || !port) throw new DomainError('FEATURE_OFF', 'Per-diem moves are not enabled yet');
    sender = await resolve(deps, input.senderEnrolmentId, true);
    recipient = await resolve(deps, input.recipientEnrolmentId, true);
    if (sender.homeRef !== recipient.homeRef) throw new DomainError('VALIDATION_FAILED', 'Both per-diems must be in the same home');
    if (sender.accountRef === recipient.accountRef) throw new DomainError('VALIDATION_FAILED', 'A per-diem cannot send to itself');
    run = new Runner(deps, port, workflowId, amount, `${base}${HOME_TAG}${homeTag(sender.homeRef)}`, now);
  } else {
    // A running workflow resumes from what is stored: no flag, status, account or home guard (a missing ref is found only if a call needs it).
    const m = /^(pdm1:[^:]+:[^:]+):h=([0-9a-f]{16})$/.exec(existing.note ?? '');
    if (!m || m[1] !== base) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This workflow id was used with different input');
    storedHome = m[2];
    run = new Runner(deps, port, workflowId, amount, existing.note ?? '', now);
    try {
      sender = await resolve(deps, input.senderEnrolmentId, false);
      recipient = await resolve(deps, input.recipientEnrolmentId, false);
    } catch (e) {
      // A deleted member row or a null party: a person reads it; nothing is paid from here.
      if (e instanceof DomainError && e.code === 'NOT_FOUND') throw await run.cannotResume('out');
      throw e;
    }
  }

  const home = sender.homeRef;
  const refs = (leg: MoveLeg, pick: () => [string | undefined, string | undefined]) => async (): Promise<{ fromRef: string; toRef: string }> => {
    // Never pay from a home other than the one the first leg was made against.
    if (storedHome !== undefined && homeTag(home) !== storedHome) throw await run.cannotResume(leg, 'home_changed');
    const [fromRef, toRef] = pick();
    if (!fromRef || !toRef) throw await run.cannotResume(leg);
    return { fromRef, toRef };
  };

  // Leg 1: the sender's per-diem to the home account. Bank first: nothing else starts until it is sent.
  const out = await run.leg('out', { fromPartyId: sender.partyId, refs: refs('out', () => [sender.accountRef, home]) }, (reason) => run.explainFirstRejection(reason, sender.accountRef));
  if (out.state === 'rejected') throw await run.firstLegError(out.reason);
  if (out.state === 'pending') return run.outcome('pending', out.transfer.id, 'out');
  if (out.state === 'held') return run.stuck('out', out.transfer.id);

  // Leg 2: the home account to the recipient's per-diem.
  const inn = await run.leg('in', { toPartyId: recipient.partyId, refs: refs('in', () => [home, recipient.accountRef]) });
  if (inn.state === 'settled') return run.outcome('settled', out.transfer.id, undefined, inn.transfer.id);
  if (inn.state === 'pending') return run.outcome('pending', out.transfer.id, 'in', inn.transfer.id);
  if (inn.state === 'held') return run.stuck('in', out.transfer.id, inn.transfer.id);

  // The recipient's leg was rejected: the money sits in the home account, so it goes back to the sender, never half done.
  const undo = await run.leg('undo', { toPartyId: sender.partyId, refs: refs('undo', () => [home, sender.accountRef]) }, undefined, true);
  if (undo.state === 'settled') return run.outcome('failed', out.transfer.id, undefined, inn.transfer.id, undo.transfer.id);
  if (undo.state === 'pending') return run.outcome('pending', out.transfer.id, 'undo', inn.transfer.id, undo.transfer.id);
  return run.stuck('undo', out.transfer.id, inn.transfer.id, undo.transfer.id, 'compensation_rejected');
}

/** `strict`: the admission guards of a new move. Not strict: only what a resume cannot do without (the party); refs may be missing. */
async function resolve(deps: PerDiemMoveDeps, enrolmentId: string, strict: boolean): Promise<Side> {
  const m = (await deps.db.query<{ institution_id: string; member_party_id: string | null; status: string }>('select institution_id, member_party_id, status from org.member where id = $1', [enrolmentId])).rows[0];
  if (!m || !m.member_party_id || (strict && m.status !== 'verified' && m.status !== 'active')) throw new DomainError('NOT_FOUND', 'Enrolment not found');
  const accountRef = await perDiemAccountOf(deps.db, enrolmentId, deps.provider);
  if (strict && !accountRef) throw new DomainError('FEATURE_OFF', 'Per-diem accounts are not available for this member yet');
  const homeRef = await deps.homeOf(m.institution_id);
  if (strict && !homeRef) throw new DomainError('FEATURE_OFF', 'Per-diem accounts are not available for this institution yet');
  return { partyId: m.member_party_id, accountRef, homeRef };
}

/** A leg whose row already says where it ended (or that a person owns): no bank call. `undefined`: it still needs the bank. */
function classify(t: Transfer): LegResult | undefined {
  if (t.state === 'settled') return { state: 'settled', transfer: t };
  if (t.state === 'failed') return { state: 'rejected', transfer: t, reason: t.failureCode ?? UNVERIFIED };
  if (t.state !== 'created' && t.state !== 'submitted') return { state: 'held', transfer: t };
  return undefined;
}

interface LegSpec {
  fromPartyId?: string;
  toPartyId?: string;
  /** Resolved only when a port call is needed. */
  refs: () => Promise<{ fromRef: string; toRef: string }>;
}

class Runner {
  private readonly d: PerDiemMoveDeps;
  private readonly port: MemberAccountPort | undefined;
  private readonly workflowId: string;
  private readonly amount: Money;
  private readonly note: string;
  private readonly now: Date;
  constructor(d: PerDiemMoveDeps, port: MemberAccountPort | undefined, workflowId: string, amount: Money, note: string, now: Date) {
    this.d = d;
    this.port = port;
    this.workflowId = workflowId;
    this.amount = amount;
    this.note = note;
    this.now = now;
  }

  outcome(status: PerDiemMoveOutcome['status'], out: string, waitingOn?: MoveLeg, inn?: string, undo?: string): PerDiemMoveOutcome {
    return { status, ...(waitingOn ? { waitingOn } : {}), transfers: { out, ...(inn ? { in: inn } : {}), ...(undo ? { undo } : {}) } };
  }

  /** A leg a person owns (held, released, cancelled or reversed by staff, or a rejected compensation): the case is opened once and the answer is `stuck`. */
  async stuck(leg: MoveLeg, out: string, inn?: string, undo?: string, why = 'held_by_staff'): Promise<PerDiemMoveOutcome> {
    await this.openStuckCase(why, leg, [out, ...(inn ? [inn] : []), ...(undo ? [undo] : [])]);
    return this.outcome('stuck', out, undefined, inn, undo);
  }

  /** A resume that needs a ref which is gone: a person reads it; the caller is told only that moves are off. */
  async cannotResume(leg: MoveLeg, why = 'cannot_resume'): Promise<DomainError> {
    const found = await Promise.all((['out', 'in', 'undo'] as const).map((l) => this.d.transfers.byKey(legKey(this.workflowId, l))));
    await this.openStuckCase(why, leg, found.flatMap((t) => (t ? [t.id] : [])));
    return new DomainError('FEATURE_OFF', 'Per-diem moves are not available right now');
  }

  /** Drives one leg as far as the bank lets it go. `refine` turns a first rejection into the failure code stored with the transfer. */
  async leg(leg: MoveLeg, spec: LegSpec, refine?: (reason: MoveRejection) => Promise<string>, holdOnRejection = false): Promise<LegResult> {
    const { transfers, provider, db } = this.d;
    const key = legKey(this.workflowId, leg);
    let t = await transfers.create({ idempotencyKey: key, kind: 'p2p', ...(spec.fromPartyId ? { fromPartyId: spec.fromPartyId } : {}), ...(spec.toPartyId ? { toPartyId: spec.toPartyId } : {}), amount: this.amount, note: this.note }, this.now);
    if (t.kind !== 'p2p' || t.note !== this.note || t.amount.minor !== this.amount.minor || t.amount.currency !== this.amount.currency || t.fromPartyId !== spec.fromPartyId || t.toPartyId !== spec.toPartyId) {
      throw new DomainError('IDEMPOTENCY_CONFLICT', 'This workflow id was used with different input');
    }
    const done = classify(t);
    if (done) return done;
    if (t.state === 'created') t = await this.advance(t, 'submit');
    const after = classify(t);
    if (after) return after;

    let status: 'sent' | 'pending' | 'rejected';
    let reason: MoveRejection | undefined;
    try {
      // Resolved outside the claim (it reads through the pool), and only when no payment ref is stored yet.
      const answered = (await refOf(db, PAYMENT_REF, t.id, provider)) !== undefined || (await getMarker(db, REJECTION_MARKER, t.id)) !== undefined;
      const refs = answered ? undefined : await spec.refs();
      const port = this.port ?? (await this.noPort(leg));
      const memo = legMemo(this.workflowId, leg);
      const answer = await db.transaction(async (tx) => {
        await tx.query(`select pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [`per-diem-move:${key}`]);
        // Re-read under the claim: a run that waited for the lock finds the first run's work and calls nobody.
        const cur = (await tx.query<{ state: string }>('select state from ops.transfer where id = $1', [t.id])).rows[0];
        if (!cur || cur.state !== 'submitted') return { done: true as const };
        const paymentRef = await refOf(tx, PAYMENT_REF, t.id, provider);
        if (paymentRef) {
          const v = await port.moveStatus(paymentRef);
          return { done: false as const, status: v.status, reason: v.reason };
        }
        const rejected = await getMarker(tx, REJECTION_MARKER, t.id);
        if (rejected) return { done: false as const, status: 'rejected' as const, reason: rejected as MoveRejection };
        if (!refs) throw new MemberAccountError('UNKNOWN_ACCOUNT', 'The payment ref is gone');
        const r = await port.move({ fromRef: refs.fromRef, toRef: refs.toRef, amount: this.amount, memo }, key);
        if (r.status === 'rejected') {
          // Recorded in the same transaction, so a waiter (or a replay after a crash before `fail`) never asks the bank again.
          await putMarker(tx, { kind: REJECTION_MARKER, subjectId: t.id, value: r.reason });
          return { done: false as const, status: 'rejected' as const, reason: r.reason };
        }
        await linkRef(tx, { entityType: PAYMENT_REF, entityId: t.id, provider, externalId: r.paymentRef });
        return { done: false as const, status: r.status, reason: undefined };
      });
      if (answer.done) {
        const fresh = await transfers.get(t.id);
        const r = fresh ? classify(fresh) : undefined;
        if (r) return r;
        throw new DomainError('IDEMPOTENCY_CONFLICT', 'This move is in a state that cannot continue');
      }
      status = answer.status;
      reason = answer.reason;
    } catch (e) {
      throw await this.portError(e, leg, t);
    }

    if (status === 'sent') return { state: 'settled', transfer: await this.advance(t, 'settle') };
    if (status === 'pending') {
      if (this.now.getTime() - new Date(t.createdAt).getTime() >= (this.d.stuckAfterMs ?? DEFAULT_STUCK_AFTER_MS)) await this.openStuckCase('pending_at_bank', leg, [t.id]);
      return { state: 'pending', transfer: t };
    }
    const code = reason && refine ? await refine(reason) : (reason ?? UNVERIFIED);
    if (holdOnRejection) return { state: 'held', transfer: await this.advance(t, 'hold', { failureCode: code, reason: 'compensating leg rejected' }) };
    return { state: 'rejected', transfer: await this.advance(t, 'fail', { failureCode: code, reason: 'rejected by the bank' }), reason: code };
  }

  private async noPort(leg: MoveLeg): Promise<never> {
    throw await this.cannotResume(leg);
  }

  /** `ACCOUNT_FROZEN` and `ACCOUNT_CLOSED` are the student's only when the account says so (the adapter cannot tell it from the checking account). */
  async explainFirstRejection(reason: MoveRejection, accountRef: string | undefined): Promise<string> {
    if (reason === 'INSUFFICIENT_FUNDS') return reason;
    try {
      const v = accountRef && this.port ? await this.port.account(accountRef) : undefined;
      if (v?.status === 'frozen') return 'ACCOUNT_FROZEN';
      if (v?.status === 'closed') return 'ACCOUNT_CLOSED';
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

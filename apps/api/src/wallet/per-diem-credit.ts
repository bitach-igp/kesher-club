// `creditPerDiem` (T-1285, REQ-INS-029, ADR-019 decision 2 and R3): ONE bank-first book payment from the institution's home checking account to
// a student's per-diem, an `ops.transfer` of the existing kind `allowance` driven by the T-1284 leg driver (create, submit, then settle or fail).
// The bank is the only limit and the only book: NO Zuz journal and NO Zuz credit are made here, ever (the per-diem balance is what the bank
// reports, posted later by the projection, P2). The caller owns the key (the allowance run's transfer key); it is the transfer key, the port
// key and (through `legMemo`) the memo. Nothing binds or hosts this: it is off behind `wallet.perDiem` (and the caller's `institutions.money`).
//
// Guards, in order, each before any row or port call: the key (8 to 128 characters of `[A-Za-z0-9._:-]`) and the amount (a positive USD
// `bigint` within the port's cent range) are `VALIDATION_FAILED`; the RAIL GUARD (below); a transfer under the key past `created` RESUMES
// (below); else `wallet.perDiem` on and a binding that passes `isMemberAccountPort` (`FEATURE_OFF`), the enrolment with a party and `verified`
// or `active` (`NOT_FOUND`), the student's stored per-diem account (`FEATURE_OFF`, `extra { reason: 'no_per_diem_account' }`) and the home
// (`FEATURE_OFF`).
// RAIL GUARD: an `allowance` under the key WITHOUT the `pda1:` note was made by the ledger allowance path and is never sent to the bank. The same amount and currency
// SETTLED there to the same member party answers `settled` (the student was paid on the ledger rail; no port call, no case); a different amount, or another kind, is a plain
// IDEMPOTENCY_CONFLICT; any other state is `IDEMPOTENCY_CONFLICT` with `extra { reason: 'rail_conflict' }`
// and ONE `allowance_rail_conflict` case (payload: the transfer id and amount only).
// RESUME FIRST: once a transfer with the note exists past `created`, the call finishes it from what is stored, WITHOUT the flag, status, account
// or home guard (a flag turned off, a withdrawn student or an unlinked account must never strand a payment that already left). A different
// enrolment, amount or party is `IDEMPOTENCY_CONFLICT`. The note is `pda1:{enrolmentId}:h={16-hex digest of the home ref}` (internal ids only);
// a resume whose home is no longer the one the transfer was made against, or whose refs or member are gone, pays nothing and opens the stuck case.
// Outcomes: `settled`; `pending` (left `submitted`, the next call uses `moveStatus`); `rejected` with the reason (final under the key: the bank is
// never asked again, so funding the home later does not pay it, a new payment needs a new key; `INSUFFICIENT_FUNDS` is the home short, and
// `ACCOUNT_FROZEN` or `ACCOUNT_CLOSED` only when `port.account` confirms the STUDENT's account has that status, else `REJECTED_UNVERIFIED`);
// `stuck`, with ONE `per_diem_credit_stuck` case (high, dedupe `per-diem-credit:{key}`, payload the transfer id, amount and why), after
// `stuckAfterMs` (default 24 hours) of `pending` or PROVIDER_UNAVAILABLE, on a port refusal a retry cannot cure, on a credit staff hold, or on a
// resume that cannot continue. PROVIDER_UNAVAILABLE before the window is thrown as 503 and leaves the leg for the replay.
// T-1336 (REQ-WAL-012): a CLOSED member is never credited by a NEW credit. After the resume-first check finds no stored transfer, the admission reads
// `anyClosed` (plain, no lock, an early exit: `rejected` `MEMBER_CLOSED`, NO transfer row, so a caller retrying under fresh keys leaves nothing behind),
// and the leg passes `admit` (`noneClosed`, `for share`, under the claim before its first bank call): a refusal fails the leg `MEMBER_CLOSED` with no
// bank call (no `refine`, so no `account` read), the answer is `rejected` `MEMBER_CLOSED`, final under the key (T-1291: the payment fails, nothing is
// sent), and no `per_diem_credit_stuck` case is opened. A resume never runs the plain read, and a leg with a payment ref is never asked.
// No name, mobile, email, vendor ref or account ref is in an error message, case payload or note.
import { createHash } from 'node:crypto';
import { DomainError, type Money } from '@zuz/domain';
import { isMemberAccountPort, type MemberAccountPort, type MoveRejection } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { openCase } from '../ops/cases.ts';
import type { TransferService } from '../transfers/service.ts';
import { PER_DIEM_FLAG, perDiemAccountOf } from './member-accounts.ts';
import { anyClosed, MEMBER_CLOSED, noneClosed } from './member-closed.ts';
import { classify, legMemo, PerDiemLeg, UNVERIFIED } from './per-diem-leg.ts';

export const STUCK_CASE = 'per_diem_credit_stuck';
export const RAIL_CASE = 'allowance_rail_conflict';
export const stuckCaseKey = (key: string): string => `per-diem-credit:${key}`;
export const railCaseKey = (key: string): string => `allowance-rail:${key}`;

const MIN_KEY = 8;
const MAX_KEY = 128;
const MAX_CENTS = BigInt(Number.MAX_SAFE_INTEGER);
const NOTE_PREFIX = 'pda1:';
const NOTE_SHAPE = /^pda1:([^:]+):h=([0-9a-f]{16})$/;

/** A digest of the home ref: the note holds no vendor id. */
const homeTag = (home: string | undefined): string => createHash('sha256').update(home ?? 'none').digest('hex').slice(0, 16);
/** The transfer note of a per-diem credit: internal ids and a digest of the home only. */
export const creditNote = (enrolmentId: string, home: string | undefined): string => `${NOTE_PREFIX}${enrolmentId}:h=${homeTag(home)}`;

export interface PerDiemCreditDeps {
  db: Database;
  flags: FeatureFlags;
  transfers: TransferService;
  /** The funding binding, checked with `isMemberAccountPort`. */
  port: MemberAccountPort | undefined;
  /** The ops.external_ref provider name of the per-diem binding. */
  provider: string;
  /** `perDiemHome(...)` (T-1220): `h:<chapterId>` or `undefined`. */
  homeOf: (institutionId: string, client?: SqlClient) => Promise<string | undefined>;
  /** How long a credit may stay pending or answer PROVIDER_UNAVAILABLE before a person is asked (default 24 hours). */
  stuckAfterMs?: number;
}

export interface PerDiemCreditInput {
  /** The caller's transfer key (8 to 128 characters of `A-Z a-z 0-9 . _ : -`). */
  key: string;
  enrolmentId: string;
  amount: Money;
}

export interface PerDiemCreditOutcome {
  status: 'settled' | 'pending' | 'rejected' | 'stuck';
  /** Empty only for a NEW credit refused at admission for a closed member (T-1336) when no row exists under the key; a leftover `created` row's id is returned. */
  transferId: string;
  /** With `rejected`: `INSUFFICIENT_FUNDS`, `ACCOUNT_FROZEN`, `ACCOUNT_CLOSED` or `REJECTED_UNVERIFIED`. */
  reason?: string;
}

interface Enrolment {
  institutionId: string;
  partyId: string;
}

/** Thrown inside the driver's callbacks when a resume cannot continue; turned into the stuck case and a `stuck` answer. */
class CannotResume extends Error {
  readonly why: string;
  constructor(why: string) {
    super(why);
    this.why = why;
  }
}

export async function creditPerDiem(deps: PerDiemCreditDeps, input: PerDiemCreditInput, now: Date): Promise<PerDiemCreditOutcome> {
  const { key, enrolmentId, amount } = input;
  if (typeof key !== 'string' || key.length < MIN_KEY || key.length > MAX_KEY || !/^[A-Za-z0-9._:-]+$/.test(key)) {
    throw new DomainError('VALIDATION_FAILED', 'The key must be 8 to 128 letters, digits or . _ : -');
  }
  if (typeof amount?.minor !== 'bigint' || amount.currency !== 'USD' || amount.minor <= 0n || amount.minor > MAX_CENTS) {
    throw new DomainError('VALIDATION_FAILED', 'The amount must be a positive USD amount');
  }

  const existing = await deps.transfers.byKey(key);
  const conflict = () => new DomainError('IDEMPOTENCY_CONFLICT', 'This key was used with different input');
  let stored: RegExpExecArray | null = null;
  if (existing) {
    // The stored row is read before any member lookup: it is this credit only if it is an `allowance` made by this path for this enrolment and amount.
    if (existing.kind !== 'allowance') throw conflict();
    if (!(existing.note ?? '').startsWith(NOTE_PREFIX)) {
      // Made by the ledger allowance path (its `toPartyId` is the member's party, like this credit's): the same amount settled there to the same
      // member party is paid. The one member read of the stored-row check, in this branch only.
      if (existing.amount.minor !== amount.minor || existing.amount.currency !== amount.currency) throw conflict();
      if (existing.state === 'settled') {
        const m = (await deps.db.query<{ member_party_id: string | null }>('select member_party_id from org.member where id = $1', [enrolmentId])).rows[0];
        if (!m?.member_party_id || existing.toPartyId !== m.member_party_id) throw conflict();
        return { status: 'settled', transferId: existing.id };
      }
      return railConflict(deps, existing, key, now);
    }
    stored = NOTE_SHAPE.exec(existing.note ?? '');
    if (!stored || stored[1] !== enrolmentId || existing.amount.minor !== amount.minor || existing.amount.currency !== amount.currency) throw conflict();
    const final = classify(existing);
    if (final?.state === 'settled') return { status: 'settled', transferId: existing.id };
    if (final?.state === 'rejected') return { status: 'rejected', transferId: existing.id, reason: final.reason };
    if (final?.state === 'held') return stuck(deps, key, existing.id, amount, now, 'held_by_staff');
  }
  // Money may have moved once the transfer left `created`; until then it is a new credit and every admission guard applies.
  const running = existing !== undefined && existing.state !== 'created';

  const port = isMemberAccountPort(deps.port) ? deps.port : undefined;
  let enrolment: Enrolment;
  let note: string;
  let storedHome: string | undefined;
  let accountRef: string | undefined;
  let home: string | undefined;
  if (!running) {
    if (!(await deps.flags.isOn(PER_DIEM_FLAG)) || !port) throw new DomainError('FEATURE_OFF', 'Per-diem accounts are not enabled yet');
    enrolment = (await enrolmentOf(deps, enrolmentId, true))!;
    if (await anyClosed(deps.db, [enrolment.partyId])) return { status: 'rejected', transferId: existing?.id ?? '', reason: MEMBER_CLOSED };
    accountRef = await perDiemAccountOf(deps.db, enrolmentId, deps.provider);
    if (!accountRef) throw new DomainError('FEATURE_OFF', 'Per-diem accounts are not available for this member yet', { reason: 'no_per_diem_account' });
    home = await deps.homeOf(enrolment.institutionId);
    if (!home) throw new DomainError('FEATURE_OFF', 'Per-diem accounts are not available for this institution yet');
    note = creditNote(enrolmentId, home);
  } else {
    // A running credit resumes from what is stored: no flag, status, account or home guard (a missing ref is found only if a call needs it).
    storedHome = stored![2];
    note = existing.note ?? '';
    const e = await enrolmentOf(deps, enrolmentId, false);
    if (!e) return stuck(deps, key, existing.id, amount, now, 'cannot_resume');
    if (existing.toPartyId !== e.partyId || existing.fromPartyId !== undefined) throw conflict();
    enrolment = e;
  }

  // The first case the driver or this function opens for the key: it turns a 503 or a pending answer into `stuck`.
  let stuckWhy: string | undefined;
  const leg = new PerDiemLeg({
    db: deps.db,
    transfers: deps.transfers,
    provider: deps.provider,
    port: async () => port ?? Promise.reject(new CannotResume('cannot_resume')),
    key,
    kind: 'allowance',
    memo: legMemo(key),
    note,
    amount,
    toPartyId: enrolment.partyId,
    admit: (tx) => noneClosed(tx, [enrolment.partyId]),
    refs: async () => {
      // Never pay from a home other than the one the credit was made against.
      const h = home ?? (await deps.homeOf(enrolment.institutionId));
      if (storedHome !== undefined && homeTag(h) !== storedHome) throw new CannotResume('home_changed');
      const to = accountRef ?? (await perDiemAccountOf(deps.db, enrolmentId, deps.provider));
      if (!h || !to) throw new CannotResume('cannot_resume');
      return { fromRef: h, toRef: to };
    },
    refine: async (reason) => explainRejection(reason, port, deps, enrolmentId, accountRef),
    stuck: async (why, ids) => {
      stuckWhy = why;
      await openStuck(deps, key, ids[0]!, amount, now, why);
    },
    now,
    ...(deps.stuckAfterMs !== undefined ? { stuckAfterMs: deps.stuckAfterMs } : {}),
  });

  let r;
  try {
    r = await leg.run();
  } catch (e) {
    if (e instanceof CannotResume) {
      const t = await deps.transfers.byKey(key);
      return stuck(deps, key, t!.id, amount, now, e.why);
    }
    // The window has passed (or the port refused for good): the case is open and the caller is told `stuck`, not asked to retry.
    if (stuckWhy !== undefined && e instanceof DomainError) return { status: 'stuck', transferId: (await deps.transfers.byKey(key))!.id };
    throw e;
  }
  const transferId = r.transfer.id;
  if (r.state === 'settled') return { status: 'settled', transferId };
  if (r.state === 'rejected') return { status: 'rejected', transferId, reason: r.reason };
  if (r.state === 'pending') return stuckWhy !== undefined ? { status: 'stuck', transferId } : { status: 'pending', transferId };
  // A credit a person owns (held, cancelled or reversed by staff): nothing is sent, a case is opened once.
  return stuck(deps, key, transferId, amount, now, 'held_by_staff');
}

/** An unsettled `allowance` made by the ledger path under the key (no `pda1:` note): never sent to the bank. */
async function railConflict(deps: PerDiemCreditDeps, t: { id: string; amount: Money }, key: string, now: Date): Promise<never> {
  await openCase(deps.db, { kind: RAIL_CASE, dedupeKey: railCaseKey(key), severity: 'high', payload: { transferId: t.id, amount: amountOf(t.amount) }, now });
  throw new DomainError('IDEMPOTENCY_CONFLICT', 'This key belongs to a payment made another way', { reason: 'rail_conflict' });
}

async function enrolmentOf(deps: PerDiemCreditDeps, enrolmentId: string, strict: boolean): Promise<Enrolment | undefined> {
  const m = (await deps.db.query<{ institution_id: string; member_party_id: string | null; status: string }>('select institution_id, member_party_id, status from org.member where id = $1', [enrolmentId])).rows[0];
  if (!m || !m.member_party_id || (strict && m.status !== 'verified' && m.status !== 'active')) {
    if (strict) throw new DomainError('NOT_FOUND', 'Enrolment not found');
    return undefined;
  }
  return { institutionId: m.institution_id, partyId: m.member_party_id };
}

/** `ACCOUNT_FROZEN` and `ACCOUNT_CLOSED` are the student's only when the account says so (the adapter cannot tell it from the checking account). */
async function explainRejection(reason: MoveRejection, port: MemberAccountPort | undefined, deps: PerDiemCreditDeps, enrolmentId: string, known: string | undefined): Promise<string> {
  if (reason === 'INSUFFICIENT_FUNDS') return reason;
  try {
    const ref = known ?? (await perDiemAccountOf(deps.db, enrolmentId, deps.provider));
    const v = ref && port ? await port.account(ref) : undefined;
    if (v?.status === 'frozen') return 'ACCOUNT_FROZEN';
    if (v?.status === 'closed') return 'ACCOUNT_CLOSED';
  } catch {
    // Unreadable is unconfirmed: nothing is said about the student's account.
  }
  return UNVERIFIED;
}

const amountOf = (a: Money) => ({ minor: a.minor.toString(), currency: a.currency });

async function openStuck(deps: PerDiemCreditDeps, key: string, transferId: string, amount: Money, now: Date, why: string): Promise<void> {
  await openCase(deps.db, { kind: STUCK_CASE, dedupeKey: stuckCaseKey(key), severity: 'high', payload: { transferId, amount: amountOf(amount), why }, now });
}

async function stuck(deps: PerDiemCreditDeps, key: string, transferId: string, amount: Money, now: Date, why: string): Promise<PerDiemCreditOutcome> {
  await openStuck(deps, key, transferId, amount, now, why);
  return { status: 'stuck', transferId };
}

// `resumePerDiemMoves` (T-1324, REQ-PAY-012): drives the moves T-1321 selects (`unfinishedMoves`, `pastHorizonMoves`) to an end under the same leg
// keys, with exactly one open case per move a person must look at. T-1323 hosts it; nothing else calls it.
// It drives a move only through `runPerDiemMove` with the STORED amount: that resumes from the stored legs with no flag, status, account or home
// guard (T-1163), and every bank call goes through `PerDiemLeg`'s claim under `lockLeg`. So this module takes no lock, spells no lock prefix,
// marker kind or note format, records no leg state (a leg that may still land is never `failed`, re-sent under a new key or cancelled) and
// writes no hold release time. Two kinds of "a person must look":
//  - `stuck`: the move has an `open` or `investigating` `per_diem_move_stuck` case, the workflow's own (outcome `stuck`, `cannotResume`, a port
//    refusal, the 24-hour rule). Nothing more is opened for it.
//  - `blocked`: this function cannot drive the move and no open stuck case exists: a `per_diem_move_resume_blocked` case through
//    `reopenableCase` (an open or investigating one is left as it is, a resolved or dismissed one is reopened). Its payload is the workflow id
//    (or the `out` transfer id when the key has no `:out` suffix) and a reason, nothing else.
import { DomainError } from '@zuz/domain';
import { reopenableCase } from './load-cases.ts';
import { STUCK_CASE, legKey, parseMoveNote, runPerDiemMove, stuckCaseKey, type PerDiemMoveDeps } from './per-diem-move.ts';
import { RESUME_CASE_PREFIX, heldMovesWithoutCase, pastHorizonMoves, unfinishedMoves, type MoveCursor, type UnfinishedMove } from './per-diem-move-select.ts';

export const RESUME_BLOCKED_CASE = 'per_diem_move_resume_blocked';

/** The one case key of a blocked move: `{prefix}{workflowId}`, or `{prefix}key:{outId}` for a first leg whose key has no `:out` suffix (T-1321's SQL reads both). */
export const resumeBlockedKey = (workflowId: string | undefined, outId: string): string => (workflowId !== undefined ? `${RESUME_CASE_PREFIX}${workflowId}` : `${RESUME_CASE_PREFIX}key:${outId}`);

export interface MoveResumeResult {
  /** Held `in` or `undo` legs with no case that this pass opened or reopened a case for (T-1325). */
  held: number;
  settled: number;
  /** Compensated (or the first leg rejected): the sender is whole. */
  failed: number;
  /** A leg is still pending at the bank, or the bank is unavailable: nothing was written. */
  pending: number;
  /** The move has an open stuck case of the workflow. */
  stuck: number;
  /** A resume-blocked case is open for it (this pass or an earlier one). */
  blocked: number;
  /** Past the horizon and surfaced as a blocked case. */
  pastHorizon: number;
  /** Moves whose drive threw something that is not a `DomainError` (possibly transient): no case, retried next lap. */
  errors: number;
  /** The cursor for the next page, kept by the caller (T-1321). */
  next: MoveCursor | undefined;
  /** The first unexpected error, for the caller to raise after it has kept `next`. */
  fault?: unknown;
}

type Counted = 'settled' | 'failed' | 'pending' | 'stuck' | 'blocked';

/** True while a stuck case of the workflow is `open` or `investigating`. */
async function stuckOpen(deps: PerDiemMoveDeps, workflowId: string): Promise<boolean> {
  const r = await deps.db.query(`select 1 from ops.case where kind = $1 and dedupe_key = $2 and status in ('open', 'investigating')`, [STUCK_CASE, stuckCaseKey(workflowId)]);
  return r.rows.length > 0;
}

async function block(deps: PerDiemMoveDeps, m: Pick<UnfinishedMove, 'workflowId' | 'outId'>, reason: string, now: Date): Promise<boolean> {
  return reopenableCase(deps.db, {
    kind: RESUME_BLOCKED_CASE,
    dedupeKey: resumeBlockedKey(m.workflowId, m.outId),
    severity: 'high',
    payload: m.workflowId !== undefined ? { workflowId: m.workflowId, reason } : { outId: m.outId, reason },
    now,
  });
}

/** What stops a move before any port call: a key with no workflow id, a note that is not a move's, or a row of someone else under a leg key. */
function unusable(m: UnfinishedMove): string | undefined {
  if (m.workflowId === undefined) return 'bad_key';
  if (!parseMoveNote(m.note)) return 'bad_note';
  if (m.foreignSibling) return `foreign_${m.foreignSibling}`;
  return undefined;
}

/** Drives one move; a `DomainError` is mapped, anything else is thrown to the caller (counted as an error, never a case). */
async function drive(deps: PerDiemMoveDeps, m: UnfinishedMove, workflowId: string, senders: { sender: string; recipient: string }, now: Date): Promise<Counted> {
  try {
    const o = await runPerDiemMove(deps, { workflowId, senderEnrolmentId: senders.sender, recipientEnrolmentId: senders.recipient, amount: m.amount }, now);
    if (o.status === 'pending') return (await stuckOpen(deps, workflowId)) ? 'stuck' : 'pending';
    if (o.status === 'stuck') {
      // `stuck` counts only with an open case: a person who resolved it while a leg is still held leaves nobody looking, so surface it as blocked.
      if (await stuckOpen(deps, workflowId)) return 'stuck';
      await block(deps, m, 'stuck', now);
      return 'blocked';
    }
    return o.status;
  } catch (e) {
    if (!(e instanceof DomainError)) throw e;
    // The bank rejected the first leg while the caller was away: PerDiemLeg recorded it, nothing moved and the sender is whole.
    const out = await deps.transfers.byKey(legKey(workflowId, 'out'));
    if (out?.state === 'failed') return 'failed';
    if (await stuckOpen(deps, workflowId)) return 'stuck';
    if (e.code === 'PROVIDER_UNAVAILABLE') return 'pending';
    await block(deps, m, e.code, now);
    return 'blocked';
  }
}

/**
 * One pass: drives the page `unfinishedMoves` selects, then surfaces the moves past the horizon. A throw that is not a `DomainError` is counted
 * and the pass goes on (it is NOT rethrown: the caller would lose `next`, and a move that always throws would pin the page); the first one is
 * `fault`. A failure of the selection query itself is thrown: there is no page and no cursor to keep. The two reads after the page (past the
 * horizon, held legs) are counted, never thrown (T-1339): a failed read adds one to `errors`, sets `fault` if nothing earlier did, skips that
 * section only, and the result still carries `next`.
 */
export async function resumePerDiemMoves(deps: PerDiemMoveDeps, now: Date, opts: { limit?: number; after?: MoveCursor } = {}): Promise<MoveResumeResult> {
  const market = deps.transfers.market;
  const page = await unfinishedMoves(deps.db, market, now, { limit: opts.limit, after: opts.after });
  const result: MoveResumeResult = { held: 0, settled: 0, failed: 0, pending: 0, stuck: 0, blocked: 0, pastHorizon: 0, errors: 0, next: page.next };
  const fail = (e: unknown): void => {
    result.errors += 1;
    if (!('fault' in result)) result.fault = e;
  };

  for (const m of page.moves) {
    try {
      const why = unusable(m);
      if (why !== undefined) {
        await block(deps, m, why, now);
        result.blocked += 1;
        continue;
      }
      const note = parseMoveNote(m.note)!;
      result[await drive(deps, m, m.workflowId!, { sender: note.senderEnrolmentId, recipient: note.recipientEnrolmentId }, now)] += 1;
    } catch (e) {
      fail(e);
    }
  }

  // The two reads below run after the page was driven: a throw of either is counted (`fail`), never thrown, so the caller still keeps `next`.
  try {
    for (const m of await pastHorizonMoves(deps.db, market, now, opts.limit)) {
      try {
        await block(deps, m, 'past_horizon', now);
        result.pastHorizon += 1;
      } catch (e) {
        fail(e);
      }
    }
  } catch (e) {
    fail(e);
  }

  // T-1325: a held leg no one is looking at. Nothing is driven or changed; a case is opened (or reopened) and counted only when a row was written.
  try {
    for (const m of await heldMovesWithoutCase(deps.db, market, now, opts.limit)) {
      try {
        if (await block(deps, m, m.heldLeg === 'in' ? 'held_in' : 'held_undo', now)) result.held += 1;
      } catch (e) {
        fail(e);
      }
    }
  } catch (e) {
    fail(e);
  }
  return result;
}

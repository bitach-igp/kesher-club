// Which per-diem moves are unfinished (T-1321, REQ-PAY-012): the READ side of the move resume. `unfinishedMoves` selects the first legs
// (`{id}:out`) of moves that may still need a leg driven, oldest first, a page at a time with a cursor the caller keeps; `pastHorizonMoves`
// selects the same moves once they are older than the horizon, so they are surfaced to a person rather than silently ignored. T-1324 drives
// what this selects; T-1323 hosts it; T-1322's partial index follows the WHERE clauses of the two SQL constants below.
// It makes NO port call, opens NO case and writes NOTHING (rotation is the cursor, kept by the caller). It takes no lock and spells no lock
// prefix or marker kind. A move's legs are rows of `ops.transfer` (T-1163): `{id}:out` carries only `from_party_id`; `{id}:in` and `{id}:undo`
// carry only `to_party_id`; every leg carries the same note, `pdm1:{sender}:{recipient}:h={home tag}`.
//
// A sibling leg MATCHES only when it is the per-diem leg the workflow would have written: kind `p2p`, no `from_party_id`, a `to_party_id` and
// a note EQUAL to the `out` leg's. Idempotency keys are global, so a row under `{id}:in` or `{id}:undo` that does not match is FOREIGN (a
// member's ledger send, or anything else that took the key): it never counts as a leg, the move is selected, and the row carries
// `foreignSibling` so T-1324 opens its case without driving the move. A leg is FINAL when its state is not `created` or `submitted`.
import { money, type Money } from '@zuz/domain';
import type { Market } from '@zuz/ports';
import type { Database } from '../db.ts';
import { NOTE_PREFIX, stuckCaseKey } from './per-diem-move.ts';

/** How many first legs one pass reads (each move can make up to three port calls, so a pass makes at most 60). ASSUMED. */
export const MOVE_RESUME_LIMIT = 20;
/** A move younger than this is left to its live request. ASSUMED 5 minutes. */
export const MOVE_RESUME_MIN_AGE_MS = 5 * 60 * 1000;
/** A move older than this is `pastHorizonMoves`'s. ASSUMED 30 days. */
export const MOVE_RESUME_HORIZON_MS = 30 * 24 * 60 * 60 * 1000;
/** How long past the horizon a move is still surfaced. ASSUMED 7 days. */
export const MOVE_PAST_HORIZON_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** The case-key prefix of T-1324's `per_diem_move_resume_blocked` case (`{prefix}{workflowId}`); `pastHorizonMoves` skips a move that has one open. */
export const RESUME_CASE_PREFIX = 'per-diem-move-resume:';

/** The suffix of a first leg's key (T-1163 `legKey(id, 'out')`); the workflow id is the key without it. */
const OUT_SUFFIX = ':out';

/** Where the next page starts: the last row's `(createdAt, id)`. */
export interface MoveCursor {
  createdAt: Date;
  id: string;
}

export interface UnfinishedMove {
  /** The `out` leg's transfer id. */
  outId: string;
  /** The key without `:out`; `undefined` for a key that does not end in it. */
  workflowId: string | undefined;
  outKey: string;
  note: string;
  /** The stored amount, never recomputed. */
  amount: Money;
  createdAt: Date;
  /** Set when a row under `{id}:in` or `{id}:undo` is not this move's leg (`in` first when both are). */
  foreignSibling?: 'in' | 'undo';
}

export interface MovePage {
  moves: UnfinishedMove[];
  /** The last row's cursor when the page was full, else `undefined` (the next call starts again from the oldest). */
  next: MoveCursor | undefined;
}

// The prefix is a literal built from the constant when the module loads, not a bind parameter: it is not input, and a literal lets the
// planner match T-1322's partial index (`note like 'pdm1:%'`).
const WORKFLOW_ID = `case when right(o.idempotency_key, 4) = '${OUT_SUFFIX}' then left(o.idempotency_key, -4) end`;

const FIRST_LEG = `o.kind = 'p2p' and o.to_party_id is null and o.from_party_id is not null and o.note like '${NOTE_PREFIX}%'
        and o.state in ('submitted', 'settled')
        and o.market = $1`;

// `t.note = o.note` is null for a sibling with no note: `coalesce` makes that "does not match". A key that does not end in `:out` has no
// siblings (the key expression is null, so nothing joins).
const SIBLING = (leg: 'in' | 'undo'): string =>
  `left join lateral (
      select t.state, coalesce(t.kind = 'p2p' and t.from_party_id is null and t.to_party_id is not null and t.note = o.note, false) as matches
        from ops.transfer t
       where t.idempotency_key = ${WORKFLOW_ID} || ':${leg}'
    ) ${leg === 'in' ? 'i' : 'u'} on true`;

const COLUMNS = `o.id, o.idempotency_key, o.note, o.amount_minor, o.currency, o.created_at,
       case when i.state is not null and not i.matches then 'in' when u.state is not null and not u.matches then 'undo' end as foreign_sibling`;

// Unfinished: the first leg is still `submitted`; or it settled and the move is not done: no matching `in`, an `in` that is not final, an
// `in` that failed with no matching `undo` or an `undo` that is not final; or a foreign sibling exists. A foreign sibling is never read as
// a leg, so with one under `in` the matching `in` is absent and the move is selected whatever state the foreign row is in.
const UNFINISHED = `(o.state = 'submitted'
        or (i.state is not null and not i.matches)
        or (u.state is not null and not u.matches)
        or i.state is null
        or i.state in ('created', 'submitted')
        or (i.state = 'failed' and (u.state is null or u.state in ('created', 'submitted'))))`;

/**
 * Parameters: $1 market, $2 newest allowed `created_at` (now - MOVE_RESUME_MIN_AGE_MS), $3 the horizon (now - MOVE_RESUME_HORIZON_MS, exclusive),
 * $4 and $5 the cursor `(created_at, id)` (`-infinity` and the nil uuid when there is none), $6 limit. Oldest first, `id` the tiebreak.
 */
export const MOVE_RESUME_SQL = `select ${COLUMNS}
  from ops.transfer o
  ${SIBLING('in')}
  ${SIBLING('undo')}
 where ${FIRST_LEG}
        and o.created_at <= $2 and o.created_at > $3
        and (o.created_at, o.id) > ($4, $5)
        and ${UNFINISHED}
 order by o.created_at, o.id
 limit $6`;

/**
 * The same predicate over the window past the horizon. Parameters: $1 market, $2 the horizon (now - MOVE_RESUME_HORIZON_MS, inclusive upper
 * bound), $3 the window's start (the horizon - MOVE_PAST_HORIZON_WINDOW_MS, exclusive), $4 limit. Moves that already have an `open` or
 * `investigating` case under the workflow's stuck case (T-1163) or T-1324's resume case (or, for a key with no `:out`, the resume case of the
 * transfer id) are left out, so a pass never re-reads one a person holds.
 */
export const MOVE_PAST_HORIZON_SQL = `select ${COLUMNS}
  from ops.transfer o
  ${SIBLING('in')}
  ${SIBLING('undo')}
 where ${FIRST_LEG}
        and o.created_at <= $2 and o.created_at > $3
        and ${UNFINISHED}
        and not exists (
          select 1 from ops.case c
           where c.status in ('open', 'investigating')
             and c.dedupe_key = any(array[
               '${stuckCaseKey('')}' || ${WORKFLOW_ID},
               '${RESUME_CASE_PREFIX}' || ${WORKFLOW_ID},
               '${RESUME_CASE_PREFIX}key:' || o.id::text
             ])
        )
 order by o.created_at, o.id
 limit $4`;

/**
 * T-1325: the held legs nobody is looking at. First legs that settled whose MATCHING `in` or `undo` sibling is `pending_hold`, in the window
 * from the minimum age back to the horizon plus the past-horizon window, with no `open` or `investigating` case of the workflow's or of T-1324.
 * Parameters: $1 market, $2 newest allowed `created_at` (now - MOVE_RESUME_MIN_AGE_MS), $3 the oldest (now - horizon - window, exclusive), $4 limit.
 * `resolved` and `dismissed` cases do not exclude a move: resolving a case does not release the hold. Served by T-1322's index (no migration).
 */
export const HELD_WITHOUT_CASE_SQL = `select o.id, o.idempotency_key, o.created_at,
       case when i.matches and i.state = 'pending_hold' then 'in' else 'undo' end as held_leg
  from ops.transfer o
  ${SIBLING('in')}
  ${SIBLING('undo')}
 where ${FIRST_LEG}
        and o.state = 'settled'
        and o.created_at <= $2 and o.created_at > $3
        and ((i.matches and i.state = 'pending_hold') or (u.matches and u.state = 'pending_hold'))
        and not exists (
          select 1 from ops.case c
           where c.status in ('open', 'investigating')
             and c.dedupe_key = any(array[
               '${stuckCaseKey('')}' || ${WORKFLOW_ID},
               '${RESUME_CASE_PREFIX}' || ${WORKFLOW_ID}
             ])
        )
 order by o.created_at, o.id
 limit $4`;

export interface HeldMove {
  /** The `out` leg's transfer id. */
  outId: string;
  workflowId: string;
  createdAt: Date;
  /** `in` when both are held. */
  heldLeg: 'in' | 'undo';
}

interface HeldRow {
  id: string;
  idempotency_key: string;
  created_at: string | Date;
  held_leg: 'in' | 'undo';
}

interface Row {
  id: string;
  idempotency_key: string;
  note: string;
  amount_minor: string | bigint;
  currency: Money['currency'];
  created_at: string | Date;
  foreign_sibling: 'in' | 'undo' | null;
}

const NIL_UUID = '00000000-0000-0000-0000-000000000000';

function toMove(r: Row): UnfinishedMove {
  const key = r.idempotency_key;
  return {
    outId: r.id,
    workflowId: key.endsWith(OUT_SUFFIX) ? key.slice(0, -OUT_SUFFIX.length) : undefined,
    outKey: key,
    note: r.note,
    amount: money(BigInt(r.amount_minor), r.currency),
    createdAt: new Date(r.created_at),
    ...(r.foreign_sibling ? { foreignSibling: r.foreign_sibling } : {}),
  };
}

const clampLimit = (limit: number | undefined): number => (limit === undefined || !Number.isFinite(limit) ? MOVE_RESUME_LIMIT : Math.max(1, Math.floor(limit)));

/**
 * At most `limit` first legs of unfinished moves between the minimum age and the horizon, oldest first, after `after` when given. `next` is
 * set only when the page was full: the caller keeps it, and a call without it starts again from the oldest, so every unfinished move is
 * visited within `ceil(n / limit)` calls and one that cannot be driven never holds the front.
 */
export async function unfinishedMoves(db: Pick<Database, 'query'>, market: Market, now: Date, opts: { limit?: number | undefined; after?: MoveCursor | undefined } = {}): Promise<MovePage> {
  const limit = clampLimit(opts.limit);
  const after = opts.after;
  const r = await db.query<Row>(MOVE_RESUME_SQL, [
    market,
    new Date(now.getTime() - MOVE_RESUME_MIN_AGE_MS),
    new Date(now.getTime() - MOVE_RESUME_HORIZON_MS),
    after ? after.createdAt : '-infinity',
    after ? after.id : NIL_UUID,
    limit,
  ]);
  const moves = r.rows.map(toMove);
  const last = moves[moves.length - 1];
  return { moves, next: moves.length >= limit && last ? { createdAt: last.createdAt, id: last.outId } : undefined };
}

/** The moves that are still unfinished after the horizon, for up to `MOVE_PAST_HORIZON_WINDOW_MS` more, oldest first, without those a person already holds. */
export async function pastHorizonMoves(db: Pick<Database, 'query'>, market: Market, now: Date, limit: number = MOVE_RESUME_LIMIT): Promise<UnfinishedMove[]> {
  const horizon = new Date(now.getTime() - MOVE_RESUME_HORIZON_MS);
  const r = await db.query<Row>(MOVE_PAST_HORIZON_SQL, [market, horizon, new Date(horizon.getTime() - MOVE_PAST_HORIZON_WINDOW_MS), clampLimit(limit)]);
  return r.rows.map(toMove);
}

/**
 * Moves whose settled first leg has a held `in` or `undo` leg and no case a person holds, oldest first (T-1325). No cursor: each row gets an open
 * case in the same pass, and that drops it from the next read. Makes no port call and writes nothing.
 */
export async function heldMovesWithoutCase(db: Pick<Database, 'query'>, market: Market, now: Date, limit: number = MOVE_RESUME_LIMIT): Promise<HeldMove[]> {
  const newest = new Date(now.getTime() - MOVE_RESUME_MIN_AGE_MS);
  const oldest = new Date(now.getTime() - MOVE_RESUME_HORIZON_MS - MOVE_PAST_HORIZON_WINDOW_MS);
  const r = await db.query<HeldRow>(HELD_WITHOUT_CASE_SQL, [market, newest, oldest, clampLimit(limit)]);
  return r.rows.map((x) => ({ outId: x.id, workflowId: x.idempotency_key.slice(0, -OUT_SUFFIX.length), createdAt: new Date(x.created_at), heldLeg: x.held_leg }));
}

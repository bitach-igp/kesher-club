// TST-PAY-012 which per-diem moves are unfinished (T-1321, REQ-PAY-012): the read side of the move resume. PGlite; the legs are written through
// TransferService exactly as PerDiemLeg writes them (create under the leg key with the move's parties and note, submit, then settle or fail),
// and the clock is injected: nothing here reads the wall clock. Money asserts compare bigint.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import type { TransferState } from '../transfers/state-machine.ts';
import {
  MOVE_PAST_HORIZON_SQL,
  MOVE_PAST_HORIZON_WINDOW_MS,
  MOVE_RESUME_HORIZON_MS,
  MOVE_RESUME_LIMIT,
  MOVE_RESUME_MIN_AGE_MS,
  MOVE_RESUME_SQL,
  HELD_WITHOUT_CASE_SQL,
  RESUME_CASE_PREFIX,
  heldMovesWithoutCase,
  pastHorizonMoves,
  unfinishedMoves,
  type MoveCursor,
  type MovePage,
  type UnfinishedMove,
} from './per-diem-move-select.ts';
import { NOTE_PREFIX, legKey, parseMoveNote, stuckCaseKey } from './per-diem-move.ts';

const NOW = new Date('2026-12-08T12:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ago = (now: Date, ms: number) => new Date(now.getTime() - ms);

let db: TestDatabase;
let il: TransferService;
let us: TransferService;
beforeAll(async () => {
  db = await createTestDatabase();
  il = new TransferService(db, 'IL');
  us = new TransferService(db, 'US');
}, 60_000);
afterAll(() => db.close());

let n = 0;
const wfId = () => `wf-${++n}-${uuidv7(NOW)}`;
const noteOf = () => `pdm1:${uuidv7(NOW)}:${uuidv7(NOW)}:h=0123456789abcdef`;
const usd = (minor: bigint) => ({ minor, currency: 'USD' as const });

/** A transfer under `key`, driven to `state` the way a leg is (create, submit, then settle, fail or hold), all stamped `at`. */
async function row(svc: TransferService, key: string, state: Exclude<TransferState, 'pending' | 'reversed' | 'cancelled'>, o: { from?: string; to?: string; note: string; at: Date; kind?: 'p2p' | 'load'; amount?: bigint }): Promise<string> {
  const t = await svc.create(
    { idempotencyKey: key, kind: o.kind ?? 'p2p', ...(o.from ? { fromPartyId: o.from } : {}), ...(o.to ? { toPartyId: o.to } : {}), amount: usd(o.amount ?? 2_500n), note: o.note },
    o.at,
  );
  if (state === 'created') return t.id;
  await svc.apply(t.id, 'submit', o.at);
  if (state === 'settled') await svc.apply(t.id, 'settle', o.at);
  if (state === 'failed') await svc.apply(t.id, 'fail', o.at, { failureCode: 'INSUFFICIENT_FUNDS' });
  if (state === 'pending_hold') await svc.apply(t.id, 'hold', o.at, { holdReleasesAt: new Date(o.at.getTime() + 2 * HOUR) });
  return t.id;
}

type LegState = Exclude<TransferState, 'pending' | 'reversed' | 'cancelled'>;
interface Move {
  out: LegState;
  in?: LegState;
  undo?: LegState;
  /** How long before `now` the first leg was created (default 10 minutes). */
  age?: number;
  now?: Date;
  svc?: TransferService;
  wf?: string;
  note?: string;
  amount?: bigint;
}
/** A move as T-1163 writes it: `out` has only the sender, `in` and `undo` only the recipient and the sender, all with the one note. */
async function move(m: Move): Promise<{ wf: string; outId: string; note: string; at: Date }> {
  const wf = m.wf ?? wfId();
  const note = m.note ?? noteOf();
  const at = ago(m.now ?? NOW, m.age ?? 10 * MIN);
  const svc = m.svc ?? il;
  const sender = uuidv7(NOW);
  const recipient = uuidv7(NOW);
  const outId = await row(svc, legKey(wf, 'out'), m.out, { from: sender, note, at, ...(m.amount ? { amount: m.amount } : {}) });
  if (m.in) await row(svc, legKey(wf, 'in'), m.in, { to: recipient, note, at: new Date(at.getTime() + 1_000), ...(m.amount ? { amount: m.amount } : {}) });
  if (m.undo) await row(svc, legKey(wf, 'undo'), m.undo, { to: sender, note, at: new Date(at.getTime() + 2_000), ...(m.amount ? { amount: m.amount } : {}) });
  return { wf, outId, note, at };
}

const everything = { limit: 500 };
const only = (rows: readonly UnfinishedMove[], ...wfs: (string | undefined)[]) => rows.filter((r) => wfs.includes(r.workflowId));
const ids = (rows: readonly { workflowId: string | undefined }[]) => rows.map((r) => r.workflowId);
const pick = async (...wfs: string[]) => only((await unfinishedMoves(db, 'IL', NOW, everything)).moves, ...wfs);

describe('the unfinished per-diem moves (T-1321)', () => {
  describe('selected', () => {
    it.each<[string, Move]>([
      ['out submitted', { out: 'submitted' }],
      ['out settled with no in', { out: 'settled' }],
      ['in submitted', { out: 'settled', in: 'submitted' }],
      ['in created', { out: 'settled', in: 'created' }],
      ['in failed with no undo', { out: 'settled', in: 'failed' }],
      ['undo created', { out: 'settled', in: 'failed', undo: 'created' }],
      ['undo submitted', { out: 'settled', in: 'failed', undo: 'submitted' }],
    ])('%s: the move comes back with its workflow id, the stored bigint amount and its note', async (_name, spec) => {
      const m = await move({ ...spec, amount: 123_456_789_012n });
      const got = await pick(m.wf);
      expect(got).toHaveLength(1);
      const r = got[0]!;
      expect(r).toEqual({ outId: m.outId, workflowId: m.wf, outKey: legKey(m.wf, 'out'), note: m.note, amount: { minor: 123_456_789_012n, currency: 'USD' }, createdAt: m.at });
      expect(typeof r.amount.minor).toBe('bigint');
      expect('foreignSibling' in r).toBe(false);
    });
  });

  describe('not selected', () => {
    it.each<[string, Move]>([
      ['out created (it sent nothing: its caller restarts it)', { out: 'created' }],
      ['out failed (the first leg was rejected)', { out: 'failed' }],
      ['out pending_hold (a person owns it)', { out: 'pending_hold' }],
      ['both settled', { out: 'settled', in: 'settled' }],
      ['in pending_hold (a person owns it)', { out: 'settled', in: 'pending_hold' }],
      ['in failed and undo settled', { out: 'settled', in: 'failed', undo: 'settled' }],
      ['in failed and undo failed', { out: 'settled', in: 'failed', undo: 'failed' }],
      ['in failed and undo pending_hold', { out: 'settled', in: 'failed', undo: 'pending_hold' }],
    ])('%s', async (_name, spec) => {
      const m = await move(spec);
      expect(await pick(m.wf)).toEqual([]);
    });

    it('a move of another market is not read', async () => {
      const m = await move({ out: 'submitted', svc: us });
      expect(await pick(m.wf)).toEqual([]);
      const page = await unfinishedMoves(db, 'US', NOW, everything);
      expect(ids(page.moves)).toContain(m.wf);
    });

    it('a ledger send with two parties whose note starts pdm1: and whose key ends :out is not a first leg', async () => {
      const wf = wfId();
      await row(il, legKey(wf, 'out'), 'submitted', { from: uuidv7(NOW), to: uuidv7(NOW), note: noteOf(), at: ago(NOW, 10 * MIN) });
      const wf2 = wfId();
      await row(il, legKey(wf2, 'out'), 'settled', { from: uuidv7(NOW), to: uuidv7(NOW), note: noteOf(), at: ago(NOW, 10 * MIN) });
      expect(await pick(wf, wf2)).toEqual([]);
    });

    it('a transfer of another kind or without the pdm1: note is not a first leg', async () => {
      const a = wfId();
      await row(il, legKey(a, 'out'), 'submitted', { from: uuidv7(NOW), note: noteOf(), at: ago(NOW, 10 * MIN), kind: 'load' });
      const b = wfId();
      await row(il, legKey(b, 'out'), 'submitted', { from: uuidv7(NOW), note: 'pda1:somebody:h=0123456789abcdef', at: ago(NOW, 10 * MIN) });
      expect(await pick(a, b)).toEqual([]);
    });
  });

  describe('the clock: both sides of the minimum age and of the horizon', () => {
    it('a move 2 minutes old is not selected; one exactly 5 minutes old is; one 5 minutes less 1 ms old is not', async () => {
      const young = await move({ out: 'submitted', age: 2 * MIN });
      const edgeIn = await move({ out: 'submitted', age: MOVE_RESUME_MIN_AGE_MS });
      const edgeOut = await move({ out: 'submitted', age: MOVE_RESUME_MIN_AGE_MS - 1 });
      expect(ids(await pick(young.wf, edgeIn.wf, edgeOut.wf))).toEqual([edgeIn.wf]);
    });

    it('the same move is selected once the injected clock passes the minimum age', async () => {
      const m = await move({ out: 'submitted', age: 2 * MIN });
      expect(ids(only((await unfinishedMoves(db, 'IL', NOW, everything)).moves, m.wf))).toEqual([]);
      const later = new Date(NOW.getTime() + 3 * MIN);
      expect(ids(only((await unfinishedMoves(db, 'IL', later, everything)).moves, m.wf))).toEqual([m.wf]);
    });

    it('a move 31 days old is not selected; one 30 days less 1 ms old is; one exactly 30 days old is not (past the horizon)', async () => {
      const old = await move({ out: 'submitted', age: 31 * DAY });
      const inside = await move({ out: 'submitted', age: MOVE_RESUME_HORIZON_MS - 1 });
      const edge = await move({ out: 'submitted', age: MOVE_RESUME_HORIZON_MS });
      expect(ids(await pick(old.wf, inside.wf, edge.wf))).toEqual([inside.wf]);
    });

    it('the constants are the card\'s assumptions', () => {
      expect([MOVE_RESUME_LIMIT, MOVE_RESUME_MIN_AGE_MS, MOVE_RESUME_HORIZON_MS, MOVE_PAST_HORIZON_WINDOW_MS]).toEqual([20, 5 * MIN, 30 * DAY, 7 * DAY]);
    });
  });

  describe('a foreign sibling', () => {
    /** A member's ledger send (two parties, its own note) under the key, created before the move's `out`. */
    const ledgerSend = (key: string, state: LegState) => row(il, key, state, { from: uuidv7(NOW), to: uuidv7(NOW), note: 'lunch', at: ago(NOW, 3 * HOUR) });

    it.each<LegState>(['submitted', 'settled', 'failed'])('a ledger send %s under {id}:in selects the move with foreignSibling in, and it is never read as finished', async (state) => {
      const wf = wfId();
      await ledgerSend(legKey(wf, 'in'), state);
      const m = await move({ wf, out: 'settled' });
      const r = (await pick(wf))[0]!;
      expect(r.outId).toBe(m.outId);
      expect(r.foreignSibling).toBe('in');
    });

    it('a ledger send settled under {id}:undo selects the move with foreignSibling undo', async () => {
      const wf = wfId();
      await ledgerSend(legKey(wf, 'undo'), 'settled');
      await move({ wf, out: 'settled', in: 'failed' });
      expect((await pick(wf))[0]!.foreignSibling).toBe('undo');
    });

    it('a foreign undo selects a move whose in settled, too (a foreign sibling always selects)', async () => {
      const wf = wfId();
      await ledgerSend(legKey(wf, 'undo'), 'settled');
      await move({ wf, out: 'settled', in: 'settled' });
      expect((await pick(wf))[0]!.foreignSibling).toBe('undo');
    });

    it('a one-party p2p row under {id}:in whose note differs from the out leg is foreign', async () => {
      const wf = wfId();
      await row(il, legKey(wf, 'in'), 'settled', { to: uuidv7(NOW), note: noteOf(), at: ago(NOW, 3 * HOUR) });
      await move({ wf, out: 'settled' });
      expect((await pick(wf))[0]!.foreignSibling).toBe('in');
    });

    it('a row under {id}:in with no note, with a sender, or of another kind is foreign', async () => {
      const a = wfId();
      await row(il, legKey(a, 'in'), 'settled', { to: uuidv7(NOW), note: '', at: ago(NOW, 3 * HOUR) });
      const note = noteOf();
      const b = wfId();
      await row(il, legKey(b, 'in'), 'settled', { from: uuidv7(NOW), to: uuidv7(NOW), note, at: ago(NOW, 3 * HOUR) });
      const c = wfId();
      await row(il, legKey(c, 'in'), 'settled', { to: uuidv7(NOW), note, at: ago(NOW, 3 * HOUR), kind: 'load' });
      await move({ wf: a, out: 'settled' });
      await move({ wf: b, out: 'settled', note });
      await move({ wf: c, out: 'settled', note });
      expect((await pick(a, b, c)).map((r) => [r.workflowId === a ? 'a' : r.workflowId === b ? 'b' : 'c', r.foreignSibling])).toEqual(
        expect.arrayContaining([
          ['a', 'in'],
          ['b', 'in'],
          ['c', 'in'],
        ]),
      );
    });

    it('both siblings foreign: in is reported', async () => {
      const wf = wfId();
      await ledgerSend(legKey(wf, 'in'), 'settled');
      await ledgerSend(legKey(wf, 'undo'), 'settled');
      await move({ wf, out: 'settled' });
      expect((await pick(wf))[0]!.foreignSibling).toBe('in');
    });

    it('a matching in whose note EQUALS the out leg is the move\'s own leg: a finished move is not selected', async () => {
      const m = await move({ out: 'settled', in: 'settled' });
      expect(await pick(m.wf)).toEqual([]);
    });
  });

  describe('a key that does not end in :out', () => {
    it('comes back with workflowId undefined (and finds no siblings)', async () => {
      const key = `no-suffix-${uuidv7(NOW)}`;
      const note = noteOf();
      const id = await row(il, key, 'submitted', { from: uuidv7(NOW), note, at: ago(NOW, 10 * MIN) });
      const r = (await unfinishedMoves(db, 'IL', NOW, everything)).moves.find((x) => x.outId === id);
      expect(r).toEqual({ outId: id, workflowId: undefined, outKey: key, note, amount: usd(2_500n), createdAt: ago(NOW, 10 * MIN) });
    });
  });

  describe('rotation', () => {
    // Its own clock, so the moves other tests wrote (2026) are past the horizon and the pages hold only these.
    const base = new Date('2028-03-01T12:00:00Z');
    it('limit 2 over five unfinished moves: pages of 2, 2 and 1 (next undefined), then the oldest again; oldest first by created_at', async () => {
      const ages = [5 * HOUR, 2 * HOUR, 4 * HOUR, 1 * HOUR, 3 * HOUR];
      const made = await Promise.all(ages.map((age) => move({ out: 'submitted', age, now: base })));
      const oldestFirst = made.slice().sort((a, b) => a.at.getTime() - b.at.getTime()).map((m) => m.wf);
      const p1 = await unfinishedMoves(db, 'IL', base, { limit: 2 });
      expect(ids(p1.moves)).toEqual(oldestFirst.slice(0, 2));
      expect(p1.next).toEqual({ createdAt: p1.moves[1]!.createdAt, id: p1.moves[1]!.outId });
      const p2 = await unfinishedMoves(db, 'IL', base, { limit: 2, after: p1.next });
      expect(ids(p2.moves)).toEqual(oldestFirst.slice(2, 4));
      const p3 = await unfinishedMoves(db, 'IL', base, { limit: 2, after: p2.next });
      expect(ids(p3.moves)).toEqual(oldestFirst.slice(4));
      expect(p3.next).toBeUndefined();
      const again = await unfinishedMoves(db, 'IL', base, { limit: 2, ...(p3.next ? { after: p3.next } : {}) });
      expect(ids(again.moves)).toEqual(oldestFirst.slice(0, 2));
    });

    it('a page that is not full has no cursor, and an empty one is empty', async () => {
      const far = new Date('2033-01-01T00:00:00Z');
      expect(await unfinishedMoves(db, 'IL', far, { limit: 3 })).toEqual({ moves: [], next: undefined } satisfies MovePage);
    });

    it('two moves created in the same millisecond come back in id order, and a cursor between them neither repeats nor skips one', async () => {
      const t = new Date('2029-06-01T12:00:00Z');
      const age = 20 * MIN;
      const made = await Promise.all([move({ out: 'submitted', age, now: t }), move({ out: 'submitted', age, now: t }), move({ out: 'submitted', age, now: t })]);
      const byId = made.map((m) => m.outId).sort();
      const all = await unfinishedMoves(db, 'IL', t, { limit: 10 });
      expect(all.moves.map((r) => r.outId)).toEqual(byId);
      const seen: string[] = [];
      let after: MoveCursor | undefined;
      for (let i = 0; i < 5; i++) {
        const page: MovePage = await unfinishedMoves(db, 'IL', t, { limit: 1, ...(after ? { after } : {}) });
        seen.push(...page.moves.map((r) => r.outId));
        after = page.next;
        if (!after) break;
      }
      expect(seen).toEqual(byId);
    });

    it('a move that cannot be driven (it stays unfinished) does not hold the front: the cursor moves past it', async () => {
      const t = new Date('2029-09-01T12:00:00Z');
      const stuck = await move({ out: 'submitted', age: 3 * HOUR, now: t });
      const good = await move({ out: 'submitted', age: 1 * HOUR, now: t });
      const p1 = await unfinishedMoves(db, 'IL', t, { limit: 1 });
      expect(ids(p1.moves)).toEqual([stuck.wf]);
      const p2 = await unfinishedMoves(db, 'IL', t, { limit: 1, after: p1.next });
      expect(ids(p2.moves)).toEqual([good.wf]);
    });

    it('limit defaults to MOVE_RESUME_LIMIT and is never below 1', async () => {
      const t = new Date('2031-01-01T12:00:00Z');
      for (let i = 0; i < MOVE_RESUME_LIMIT + 2; i++) await move({ out: 'submitted', age: (i + 1) * MIN + 5 * MIN, now: t });
      const page = await unfinishedMoves(db, 'IL', t);
      expect(page.moves).toHaveLength(MOVE_RESUME_LIMIT);
      expect(page.next).toBeDefined();
      expect((await unfinishedMoves(db, 'IL', t, { limit: 0 })).moves).toHaveLength(1);
    });
  });

  describe('past the horizon', () => {
    // Its own clock for the same reason.
    const t = new Date('2030-05-01T12:00:00Z');
    const putCase = (key: string, status: string) =>
      db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, 'x', $2, 'high', $3, '{}', $4)`, [uuidv7(t), key, status, t]);
    const past = async (...wfs: string[]) => only(await pastHorizonMoves(db, 'IL', t, 500), ...wfs);

    it('an unfinished move 31 days old is returned; the same read of unfinishedMoves does not return it', async () => {
      const m = await move({ out: 'submitted', age: 31 * DAY, now: t });
      expect(ids(await past(m.wf))).toEqual([m.wf]);
      expect(ids(only((await unfinishedMoves(db, 'IL', t, everything)).moves, m.wf))).toEqual([]);
      const r = (await past(m.wf))[0]!;
      expect(r.amount).toEqual(usd(2_500n));
      expect(r.note).toBe(m.note);
    });

    it('one 38 days old is not (horizon plus window); one 30 days old is still unfinishedMoves\'s', async () => {
      const gone = await move({ out: 'submitted', age: 38 * DAY, now: t });
      const young = await move({ out: 'submitted', age: 29 * DAY, now: t });
      expect(await past(gone.wf, young.wf)).toEqual([]);
    });

    it('both sides of each edge: exactly 30 days is in, exactly 37 days is out, 37 days less 1 ms is in', async () => {
      const top = await move({ out: 'submitted', age: MOVE_RESUME_HORIZON_MS, now: t });
      const bottom = await move({ out: 'submitted', age: MOVE_RESUME_HORIZON_MS + MOVE_PAST_HORIZON_WINDOW_MS, now: t });
      const justIn = await move({ out: 'submitted', age: MOVE_RESUME_HORIZON_MS + MOVE_PAST_HORIZON_WINDOW_MS - 1, now: t });
      const justOut = await move({ out: 'submitted', age: MOVE_RESUME_HORIZON_MS - 1, now: t });
      expect(ids(await past(top.wf, bottom.wf, justIn.wf, justOut.wf)).sort()).toEqual([top.wf, justIn.wf].sort());
    });

    it('a finished move 31 days old is not returned; a foreign sibling and an in that is not final are', async () => {
      const done = await move({ out: 'settled', in: 'settled', age: 31 * DAY, now: t });
      const waiting = await move({ out: 'settled', in: 'submitted', age: 31 * DAY, now: t });
      const foreign = wfId();
      await row(il, legKey(foreign, 'in'), 'settled', { from: uuidv7(t), to: uuidv7(t), note: 'lunch', at: ago(t, 32 * DAY) });
      await move({ wf: foreign, out: 'settled', age: 31 * DAY, now: t });
      expect(ids(await past(done.wf, waiting.wf, foreign)).sort()).toEqual([waiting.wf, foreign].sort());
      expect((await past(foreign))[0]!.foreignSibling).toBe('in');
    });

    it('a move with an investigating or open stuck case (per-diem-move:{id}) is not returned; a resolved one is', async () => {
      const investigating = await move({ out: 'submitted', age: 31 * DAY, now: t });
      await putCase(stuckCaseKey(investigating.wf), 'investigating');
      const open = await move({ out: 'submitted', age: 31 * DAY, now: t });
      await putCase(stuckCaseKey(open.wf), 'open');
      const resolved = await move({ out: 'submitted', age: 31 * DAY, now: t });
      await putCase(stuckCaseKey(resolved.wf), 'resolved');
      expect(ids(await past(investigating.wf, open.wf, resolved.wf))).toEqual([resolved.wf]);
    });

    it('a move with an open or investigating resume case (per-diem-move-resume:{id}) is not returned; a dismissed one is', async () => {
      const open = await move({ out: 'submitted', age: 31 * DAY, now: t });
      await putCase(`${RESUME_CASE_PREFIX}${open.wf}`, 'open');
      const investigating = await move({ out: 'submitted', age: 31 * DAY, now: t });
      await putCase(`${RESUME_CASE_PREFIX}${investigating.wf}`, 'investigating');
      const dismissed = await move({ out: 'submitted', age: 31 * DAY, now: t });
      await putCase(`${RESUME_CASE_PREFIX}${dismissed.wf}`, 'dismissed');
      expect(ids(await past(open.wf, investigating.wf, dismissed.wf))).toEqual([dismissed.wf]);
    });

    it('a bad-key move with an open resume case on its transfer id is not returned; without one it is, with workflowId undefined', async () => {
      const mk = async () => {
        const key = `bad-${uuidv7(t)}`;
        return { key, id: await row(il, key, 'submitted', { from: uuidv7(t), note: noteOf(), at: ago(t, 31 * DAY) }) };
      };
      const held = await mk();
      const free = await mk();
      await putCase(`${RESUME_CASE_PREFIX}key:${held.id}`, 'open');
      const got = (await pastHorizonMoves(db, 'IL', t, 500)).filter((r) => r.outId === held.id || r.outId === free.id);
      expect(got.map((r) => [r.outId, r.workflowId])).toEqual([[free.id, undefined]]);
    });

    it('is oldest first, honours the limit, and does not read another market', async () => {
      const t2 = new Date('2030-11-01T12:00:00Z');
      const a = await move({ out: 'submitted', age: 33 * DAY, now: t2 });
      const b = await move({ out: 'submitted', age: 31 * DAY, now: t2 });
      const c = await move({ out: 'submitted', age: 32 * DAY, now: t2 });
      await move({ out: 'submitted', age: 32 * DAY, now: t2, svc: us });
      expect(ids(await pastHorizonMoves(db, 'IL', t2, 2))).toEqual([a.wf, c.wf]);
      expect(ids(await pastHorizonMoves(db, 'IL', t2))).toEqual([a.wf, c.wf, b.wf]);
    });
  });

  describe('the SQL', () => {
    it('writes the note prefix as a literal built from NOTE_PREFIX, never a bind parameter, and spells no lock', () => {
      for (const sql of [MOVE_RESUME_SQL, MOVE_PAST_HORIZON_SQL]) {
        expect(sql).toContain(`o.note like '${NOTE_PREFIX}%'`);
        expect(sql).not.toMatch(/advisory|hashtextextended|workflow_marker/);
        expect(sql).toContain('order by o.created_at, o.id');
      }
    });
  });

  describe('parseMoveNote', () => {
    it('reads the two enrolment ids and the home tag of a move note, and nothing else', () => {
      expect(parseMoveNote('pdm1:ab-1:cd-2:h=0123456789abcdef')).toEqual({ senderEnrolmentId: 'ab-1', recipientEnrolmentId: 'cd-2', homeTag: '0123456789abcdef' });
      for (const bad of [undefined, null, '', 'pdm1:a:b', 'pdm1:a:b:h=xyz', 'pdm1:a:b:h=0123456789ABCDEF', 'pdm1:a:b:c:h=0123456789abcdef', 'pda1:a:b:h=0123456789abcdef', 'x pdm1:a:b:h=0123456789abcdef']) expect(parseMoveNote(bad)).toBeUndefined();
    });
  });
});

// T-1325: the held legs nobody is looking at. Own clocks (2032 and later), so the moves the tests above wrote are far outside the window.
describe('held per-diem legs with no case (T-1325)', () => {
  const t = new Date('2032-05-01T12:00:00Z');
  const putCase = (key: string, status: string) =>
    db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, 'x', $2, 'high', $3, '{}', $4)`, [uuidv7(t), key, status, t]);
  const held = async (...wfs: string[]) => (await heldMovesWithoutCase(db, 'IL', t, 500)).filter((r) => wfs.includes(r.workflowId));
  const heldUndo: Move = { out: 'settled', in: 'failed', undo: 'pending_hold', now: t };
  const heldIn: Move = { out: 'settled', in: 'pending_hold', now: t };

  describe('selected', () => {
    it('a held undo with no case: heldLeg undo, with the out leg id, the workflow id and the created_at', async () => {
      const m = await move(heldUndo);
      expect(await held(m.wf)).toEqual([{ outId: m.outId, workflowId: m.wf, createdAt: m.at, heldLeg: 'undo' }]);
    });

    it('a held in with no case: heldLeg in', async () => {
      const m = await move(heldIn);
      expect((await held(m.wf)).map((r) => r.heldLeg)).toEqual(['in']);
    });

    it('both held: one row, heldLeg in', async () => {
      const m = await move({ out: 'settled', in: 'pending_hold', undo: 'pending_hold', now: t });
      expect((await held(m.wf)).map((r) => r.heldLeg)).toEqual(['in']);
    });

    it.each(['resolved', 'dismissed'])('the stuck case %s: still selected (resolving a case does not release the hold)', async (status) => {
      const m = await move(heldUndo);
      await putCase(stuckCaseKey(m.wf), status);
      expect(ids(await held(m.wf))).toEqual([m.wf]);
    });

    it.each(['resolved', 'dismissed'])('the resume-blocked case %s: still selected', async (status) => {
      const m = await move(heldUndo);
      await putCase(`${RESUME_CASE_PREFIX}${m.wf}`, status);
      expect(ids(await held(m.wf))).toEqual([m.wf]);
    });
  });

  describe('not selected', () => {
    it.each(['open', 'investigating'])('the stuck case %s', async (status) => {
      const m = await move(heldUndo);
      await putCase(stuckCaseKey(m.wf), status);
      expect(await held(m.wf)).toEqual([]);
    });

    it.each(['open', 'investigating'])('the resume-blocked case %s', async (status) => {
      const m = await move(heldIn);
      await putCase(`${RESUME_CASE_PREFIX}${m.wf}`, status);
      expect(await held(m.wf)).toEqual([]);
    });

    it('a finished move, an unfinished one (in submitted), and one of another market', async () => {
      const done = await move({ out: 'settled', in: 'settled', now: t });
      const unfinished = await move({ out: 'settled', in: 'submitted', now: t });
      const other = await move({ ...heldUndo, svc: us });
      expect(await held(done.wf, unfinished.wf, other.wf)).toEqual([]);
      expect(ids((await heldMovesWithoutCase(db, 'US', t, 500)).filter((r) => r.workflowId === other.wf))).toEqual([other.wf]);
    });

    it('a FOREIGN two-party row pending_hold under {id}:undo is never read as a leg', async () => {
      const wf = wfId();
      await row(il, legKey(wf, 'undo'), 'pending_hold', { from: uuidv7(t), to: uuidv7(t), note: 'lunch', at: ago(t, 3 * HOUR) });
      await move({ wf, out: 'settled', in: 'failed', now: t });
      expect(await held(wf)).toEqual([]);
    });

    it('an out leg pending_hold', async () => {
      const m = await move({ out: 'pending_hold', now: t });
      expect(await held(m.wf)).toEqual([]);
    });
  });

  describe('the window', () => {
    const at = async (age: number) => (await move({ ...heldUndo, age })).wf;
    it('is selected at exactly 5 minutes old, and not at 5 minutes less 1 ms', async () => {
      const edge = await at(MOVE_RESUME_MIN_AGE_MS);
      const young = await at(MOVE_RESUME_MIN_AGE_MS - 1);
      expect(ids(await held(edge, young))).toEqual([edge]);
    });

    it('is selected at 30 days plus 1 ms and at 36 days', async () => {
      const a = await at(MOVE_RESUME_HORIZON_MS + 1);
      const b = await at(36 * DAY);
      expect(ids(await held(a, b)).sort()).toEqual([a, b].sort());
    });

    it('is selected at exactly 37 days less 1 ms, and NOT at exactly 37 days', async () => {
      const total = MOVE_RESUME_HORIZON_MS + MOVE_PAST_HORIZON_WINDOW_MS;
      const inside = await at(total - 1);
      const edge = await at(total);
      expect(ids(await held(inside, edge))).toEqual([inside]);
    });
  });

  describe('order and limit', () => {
    it('limit 2 over three held moves returns the oldest two, by created_at then id', async () => {
      const t2 = new Date('2034-05-01T12:00:00Z');
      const a = await move({ ...heldUndo, now: t2, age: 3 * HOUR });
      const b = await move({ ...heldUndo, now: t2, age: 5 * HOUR });
      await move({ ...heldUndo, now: t2, age: 1 * HOUR });
      const c = await move({ ...heldUndo, now: t2, age: 4 * HOUR });
      expect(ids(await heldMovesWithoutCase(db, 'IL', t2, 2))).toEqual([b.wf, c.wf]);
      expect(ids(await heldMovesWithoutCase(db, 'IL', t2, 3))).toEqual([b.wf, c.wf, a.wf]);
    });

    it('two moves created in the same millisecond come back in id order', async () => {
      const t3 = new Date('2036-05-01T12:00:00Z');
      const made = await Promise.all([move({ ...heldUndo, now: t3 }), move({ ...heldUndo, now: t3 })]);
      expect((await heldMovesWithoutCase(db, 'IL', t3, 10)).map((r) => r.outId)).toEqual(made.map((m) => m.outId).sort());
    });
  });

  describe('the SQL', () => {
    it('names transfer_per_diem_move_idx when sequential scans are off', async () => {
      await db.query('set enable_seqscan = off');
      try {
        const r = await db.query<Record<string, string>>(`explain ${HELD_WITHOUT_CASE_SQL}`, ['IL', new Date(t.getTime() - MOVE_RESUME_MIN_AGE_MS), new Date(t.getTime() - MOVE_RESUME_HORIZON_MS - MOVE_PAST_HORIZON_WINDOW_MS), 20]);
        expect(r.rows.map((x) => Object.values(x).join(' ')).join('\n')).toContain('transfer_per_diem_move_idx');
      } finally {
        await db.query('reset enable_seqscan');
      }
    });

    it('spells each case prefix once: from stuckCaseKey and RESUME_CASE_PREFIX', () => {
      expect(HELD_WITHOUT_CASE_SQL).toContain(`'${stuckCaseKey('')}' ||`);
      expect(HELD_WITHOUT_CASE_SQL).toContain(`'${RESUME_CASE_PREFIX}' ||`);
      expect(HELD_WITHOUT_CASE_SQL).not.toMatch(/advisory|hashtextextended|workflow_marker/);
    });
  });
});

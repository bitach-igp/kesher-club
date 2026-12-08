// The per-diem move resume hosted in the worker (T-1323, REQ-PAY-012): every 5 minutes, one run calls `resumePerDiemMoves` (T-1324), which drives
// the moves T-1321 selects to an end under their own leg keys. The body is the api's; this module decides WHEN and with WHICH port. The port and
// its provider name are resolved when the run starts, never at boot (the pattern of AllowancePendingJob, T-1294).
//
// KEYED ON THE BINDING, NOT ON A FLAG, deliberately unlike T-1294: a move whose first leg left must be finished even after `p2p.enabled` or
// `wallet.perDiem` is turned off (T-1163 RESUME FIRST), or the sender's money stays in the institution's home account. The flags still gate
// STARTING a move. A market with no `member-account` binding gets zero counts, no query and no throw.
//
// The cursor (`next`) is kept in the instance and passed as `after` on the next run; a restart starts from the oldest. A `fault` the pass returns
// is raised only after `next` is stored, so a move that always throws never pins the page; a throw of the selection itself leaves the cursor as it was.
//
// No overlap: the Scheduler times the next run from the END of the last, the advisory lock skips a run while another worker task holds the job's
// lock, and this class answers `skipped` to a call that arrives while a run is going. Counts only in the result and the logs: no key, ref, amount,
// enrolment or name.
import type { FeatureFlags } from '@zuz/api/billing/capabilities';
import type { Database } from '@zuz/api/db';
import type { MoveCursor } from '@zuz/api/wallet/per-diem-move-select';
import { MOVE_RESUME_LIMIT } from '@zuz/api/wallet/per-diem-move-select';
import { resumePerDiemMoves, type MoveResumeResult } from '@zuz/api/wallet/per-diem-move-resume';
import type { PerDiemMoveDeps } from '@zuz/api/wallet/per-diem-move';
import type { MemberAccountPort } from '@zuz/ports';

export const PER_DIEM_MOVES_CYCLE_MS = 5 * 60_000;

export interface PerDiemMovesJobDeps {
  db: Database;
  flags: FeatureFlags;
  /** Called when a run starts: the market's per-diem binding, or `undefined` when none is bound. Not gated on a flag. */
  port: () => MemberAccountPort | undefined;
  /** The `ops.external_ref` provider name of that binding. */
  provider: () => string;
  transfers: PerDiemMoveDeps['transfers'];
  homeOf: PerDiemMoveDeps['homeOf'];
  limit?: number;
  clock?: () => Date;
}

export type PerDiemMovesCounts = Omit<MoveResumeResult, 'next' | 'fault'>;
export type PerDiemMovesRun = PerDiemMovesCounts | { skipped: 'running' };

const nothing = (): PerDiemMovesCounts => ({ held: 0, settled: 0, failed: 0, pending: 0, stuck: 0, blocked: 0, pastHorizon: 0, errors: 0 });

export class PerDiemMovesJob {
  private readonly d: PerDiemMovesJobDeps;
  private running = false;
  private cursor: MoveCursor | undefined;
  constructor(deps: PerDiemMovesJobDeps) {
    this.d = deps;
  }

  async run(): Promise<PerDiemMovesRun> {
    if (this.running) return { skipped: 'running' };
    this.running = true;
    try {
      const port = this.d.port();
      if (!port) return nothing();
      const now = (this.d.clock ?? (() => new Date()))();
      const deps: PerDiemMoveDeps = { db: this.d.db, flags: this.d.flags, transfers: this.d.transfers, port, provider: this.d.provider(), homeOf: this.d.homeOf };
      // A throw of the selection query itself propagates here, before the cursor is touched.
      const { next, fault, ...counts } = await resumePerDiemMoves(deps, now, { limit: this.d.limit ?? MOVE_RESUME_LIMIT, ...(this.cursor ? { after: this.cursor } : {}) });
      this.cursor = next;
      if (fault !== undefined) throw fault;
      return counts;
    } finally {
      this.running = false;
    }
  }
}

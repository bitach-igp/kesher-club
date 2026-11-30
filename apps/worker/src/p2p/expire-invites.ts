// Invite and request-link expiry (T-1135; T-1104 and T-1109 "before the flag goes on"). Until now an invite or a link past its 14 days
// ended only when its own sender listed, claimed or created, so an abandoned invite kept its sealed copy of a stranger's phone for as
// long as nobody looked. This sweep runs every cycle and ends what is due:
//   - recipient invites: `open` and `claimable` ones past their time become `expired`, each in its own transaction with its history
//     row, and the sealed phone is cleared in that same update (RecipientInviteService.expireDue);
//   - request links: `open` ones past their time become `expired` (RequestLinkService.expireDue). The request_link_guard trigger
//     refuses any update of a row that has left `open`, so that call only ever selects and writes open rows.
// A `claimed` invite or link is never touched (neither query selects it, and each update repeats its status test, so one claimed
// between the read and the write is skipped, not overwritten). A repeat finds nothing left to do, so a second worker, a lost run or an
// overlap is harmless. Each run is bounded: at most MAX_BATCHES batches of `batch` rows per kind, and what is left waits for the next
// cycle. The API still ends a sender's own rows when they look, so a lost cycle only delays the clean-up. The scheduler emits the
// usual T-0053 series for this job (`job.age_s` after a run, `job.failure` when it throws); the run's counts are in its log line.
import type { RecipientInviteService } from '@kesher/api/p2p/recipient-invite';
import type { RequestLinkService } from '@kesher/api/p2p/request-link';

export const EXPIRE_INVITES_CYCLE_MS = 15 * 60_000;
export const EXPIRE_BATCH = 500;
/** Batches per kind in one run, so a backlog (a worker down for days) is worked off over several cycles and never holds the job lock for long. */
export const MAX_BATCHES = 10;

export interface ExpireInvitesReport {
  ranAt: string;
  invitesExpired: number;
  linksExpired: number;
}

export class ExpireInvitesJob {
  private readonly invites: Pick<RecipientInviteService, 'expireDue'>;
  private readonly links: Pick<RequestLinkService, 'expireDue'>;
  private readonly clock: () => Date;
  private readonly batch: number;
  private readonly maxBatches: number;
  constructor(invites: Pick<RecipientInviteService, 'expireDue'>, links: Pick<RequestLinkService, 'expireDue'>, clock: () => Date = () => new Date(), batch = EXPIRE_BATCH, maxBatches = MAX_BATCHES) {
    this.invites = invites;
    this.links = links;
    this.clock = clock;
    this.batch = batch;
    this.maxBatches = maxBatches;
  }

  /** One pass of each kind. A failure in one does not stop the other; the first error is rethrown after both ran, so the scheduler logs the run as failed. */
  async run(): Promise<ExpireInvitesReport> {
    const now = this.clock();
    let invitesExpired = 0;
    let linksExpired = 0;
    const errors: unknown[] = [];
    try {
      invitesExpired = await this.drain((limit) => this.invites.expireDue(now, { limit }));
    } catch (e) {
      errors.push(e);
    }
    try {
      linksExpired = await this.drain((limit) => this.links.expireDue(now, undefined, limit));
    } catch (e) {
      errors.push(e);
    }
    if (errors.length > 0) throw errors[0];
    return { ranAt: now.toISOString(), invitesExpired, linksExpired };
  }

  /** Batches until one comes back short (nothing more is due) or the per-run bound is reached. */
  private async drain(expire: (limit: number) => Promise<number>): Promise<number> {
    let total = 0;
    for (let i = 0; i < this.maxBatches; i += 1) {
      const n = await expire(this.batch);
      total += n;
      if (n < this.batch) break;
    }
    return total;
  }
}

// The member confirms which of their funders may see a per-diem enrolment (T-1362, REQ-WAL-014, REQ-WAL-015, REQ-AUTH-006): GET, POST and DELETE
// /per-diem/{id}/funder write `org.member.funder_party_id`, the one column the funder's listing and report read (T-1359). Behind `wallet.perDiem`
// and a bound per-diem provider. Only the enrolment's own member (`verified` or `active`, with a per-diem account) may call; anyone else, an unknown
// id, a removed enrolment and one with no account answer the same 404 NOT_FOUND.
// Candidates are `FundingLinks.funderCandidates` (T-1367), never a second query; a candidate is confirmable only while T1-verified (owner Q8), and a
// refusal reads the same whatever the reason. The view ends only on the member's removal or the enrolment leaving verified/active (owner Q7): a
// funder who stopped being a candidate stays set. Names are display names only; nothing here returns a phone, email, plan or party id of anyone else.
import { DomainError, isUuidShape } from '@zuz/domain';
import { requireStepUp, type StepUpService } from '../auth/step-up.ts';
import type { AuditService } from '../audit/service.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { FundingLinks, CandidateSource } from '../billing/funding-links.ts';
import type { Database, SqlClient } from '../db.ts';
import { ok, requireIdempotencyKey, requirePrincipal, route, type Handler } from '../http.ts';
import type { KycService } from '../kyc/service.ts';
import type { DisplayNameService } from '../me/display-name.ts';
import { PERDIEM_ACCOUNT_REF, PER_DIEM_FLAG } from './member-accounts.ts';

export interface PerDiemFunderDeps {
  db: Database;
  flags: FeatureFlags;
  links: Pick<FundingLinks, 'funderCandidates'>;
  kyc: Pick<KycService, 'isApproved'>;
  displayNames: Pick<DisplayNameService, 'getMany'>;
  audit: AuditService;
  /** The ops.external_ref provider of the per-diem account binding; `undefined` while none is bound. */
  provider: string | undefined;
}

export interface PerDiemFunderView {
  current?: { funderId: string; name?: string; verified: boolean };
  candidates: { funderId: string; name?: string; source: CandidateSource; verified: boolean }[];
}

const REFUSED = 'Choose one of your funders';
const notFound = (): DomainError => new DomainError('NOT_FOUND', 'Per-diem account not found');
const inTx = (tx: SqlClient): Database => ({ query: tx.query, transaction: async (fn) => fn(tx) });

export class PerDiemFunderService {
  private readonly d: PerDiemFunderDeps;
  constructor(deps: PerDiemFunderDeps) {
    this.d = deps;
  }

  /** The flag and the binding first, before anything else is read. */
  async requireOn(): Promise<string> {
    if (!(await this.d.flags.isOn(PER_DIEM_FLAG)) || !this.d.provider) throw new DomainError('FEATURE_OFF', 'Per-diem accounts are not enabled yet');
    return this.d.provider;
  }

  /** The recorded funder of the caller's own enrolment; NOT_FOUND for every other case. */
  private async own(caller: string, enrolmentId: string, provider: string): Promise<{ funder: string | null }> {
    if (!isUuidShape(enrolmentId)) throw notFound();
    const r = await this.d.db.query<{ funder_party_id: string | null }>(
      `select m.funder_party_id from org.member m where m.id = $1 and m.member_party_id = $2 and m.status in ('verified', 'active')
         and exists (select 1 from ops.external_ref r where r.entity_type = '${PERDIEM_ACCOUNT_REF}' and r.entity_id = m.id and r.provider = $3)`,
      [enrolmentId, caller, provider],
    );
    if (!r.rows[0]) throw notFound();
    return { funder: r.rows[0].funder_party_id };
  }

  private async view(caller: string, current: string | null): Promise<PerDiemFunderView> {
    const candidates = (await this.d.links.funderCandidates(caller)).filter((c) => c.partyId !== current);
    const ids = [...(current ? [current] : []), ...candidates.map((c) => c.partyId)];
    const names = await this.d.displayNames.getMany(ids);
    const nameOf = (id: string) => {
      const n = names.get(id)?.displayName;
      return n ? { name: n } : {};
    };
    return {
      ...(current ? { current: { funderId: current, ...nameOf(current), verified: await this.d.kyc.isApproved(current, 'T1') } } : {}),
      candidates: await Promise.all(candidates.map(async (c) => ({ funderId: c.partyId, ...nameOf(c.partyId), source: c.source, verified: await this.d.kyc.isApproved(c.partyId, 'T1') }))),
    };
  }

  async get(caller: string, enrolmentId: string): Promise<PerDiemFunderView> {
    const provider = await this.requireOn();
    return this.view(caller, (await this.own(caller, enrolmentId, provider)).funder);
  }

  async set(caller: string, enrolmentId: string, funderId: unknown, now: Date): Promise<PerDiemFunderView> {
    const provider = await this.requireOn();
    const { funder: current } = await this.own(caller, enrolmentId, provider);
    const refuse = (): DomainError => new DomainError('VALIDATION_FAILED', REFUSED);
    if (typeof funderId !== 'string' || !isUuidShape(funderId)) throw refuse();
    const funder = funderId.toLowerCase();
    if (current === funder) return this.view(caller, current); // a replay: same body, nothing written
    const candidate = (await this.d.links.funderCandidates(caller)).some((c) => c.partyId === funder);
    if (!candidate || !(await this.d.kyc.isApproved(funder, 'T1'))) throw refuse();
    const wrote = await this.d.db.transaction(async (tx) => {
      const u = await tx.query(
        `update org.member m set funder_party_id = $1 where m.id = $2 and m.member_party_id = $3 and m.status in ('verified', 'active') and m.funder_party_id is null`,
        [funder, enrolmentId, caller],
      );
      if (!u.rowCount) return false;
      await this.d.audit.record(
        { actorId: caller, actorRole: 'member', action: 'per_diem.funder.confirmed', subject: enrolmentId, reason: 'the member confirmed which funder sees their per-diem (REQ-WAL-014)', payload: { enrolmentId, funderId: funder } },
        now,
        inTx(tx),
      );
      return true;
    });
    if (!wrote) {
      // Lost the race, or the enrolment ended in between: the same funder is a replay, another is a conflict, none is gone.
      const now2 = (await this.own(caller, enrolmentId, provider)).funder;
      if (now2 !== funder) throw new DomainError('IDEMPOTENCY_CONFLICT', 'A funder is already set for this enrolment; remove it first', { reason: 'funder_set' });
    }
    return this.view(caller, funder);
  }

  // Lock order (T-1398): `set` and `remove` both take the enrolment's `org.member` row lock first (`set` by its conditional update, `remove` by its
  // `for update`) and only then the audit chain's advisory lock inside `AuditService.record`, in the same transaction. Every other `org.member`
  // writer or locker takes no audit lock before the row (`institutions/invites.ts`, `institutions/funder-link.ts`, `wallet/member-accounts.ts`, and
  // `admin/cases.ts` with `nowait`), so no transaction holds the audit lock while waiting for a member row. `remove` locks the row whatever its funder:
  // a confirm already written (uncommitted) is waited for and then removed. Its first statement holds nothing, so waiting cannot deadlock.
  /** Clears the funder; `removed` says whether this call cleared one. `current` is never in the answer: no funder is set at the remove's commit. */
  async remove(caller: string, enrolmentId: string, now: Date): Promise<PerDiemFunderView & { removed: boolean }> {
    const provider = await this.requireOn();
    await this.own(caller, enrolmentId, provider);
    const removed = await this.d.db.transaction(async (tx) => {
      const r = await tx.query<{ funder_party_id: string | null }>(`select funder_party_id from org.member where id = $1 and member_party_id = $2 and status in ('verified', 'active') for update`, [enrolmentId, caller]);
      if (!r.rows[0]) throw notFound();
      const prior = r.rows[0].funder_party_id;
      if (!prior) return false;
      await tx.query(`update org.member set funder_party_id = null where id = $1`, [enrolmentId]);
      await this.d.audit.record(
        { actorId: caller, actorRole: 'member', action: 'per_diem.funder.removed', subject: enrolmentId, reason: 'the member removed the funder from their per-diem (REQ-WAL-014)', payload: { enrolmentId, funderId: prior } },
        now,
        inTx(tx),
      );
      return true;
    });
    return { removed, ...(await this.view(caller, null)) };
  }
}

export function perDiemFunderHandlers(service: PerDiemFunderService, stepUp: StepUpService): Record<string, Handler> {
  return {
    getPerDiemFunder: route(async (req) => {
      const p = requirePrincipal(req);
      return ok(await service.get(p.partyId, req.params['id'] ?? ''));
    }),
    setPerDiemFunder: route(async (req) => {
      const p = requirePrincipal(req);
      await service.requireOn();
      requireIdempotencyKey(req);
      // A grant of another person's view of the member's money: a fresh step-up (REQ-AUTH-006).
      await requireStepUp(stepUp, req);
      const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as { funderId?: unknown }) : {};
      return ok(await service.set(p.partyId, req.params['id'] ?? '', b.funderId, req.now));
    }),
    removePerDiemFunder: route(async (req) => {
      const p = requirePrincipal(req);
      return ok(await service.remove(p.partyId, req.params['id'] ?? '', req.now));
    }),
  };
}

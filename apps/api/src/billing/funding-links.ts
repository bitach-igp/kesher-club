// Free funding links (T-1367, REQ-WAL-015, REQ-WAL-014, REQ-INS-030): a funder with no plan and no payment method linked to a
// member, by an invite the funder sent or by the institution's sign-up link. A link grants nothing by itself: no load, no card
// control, no household row, no membership. It only makes the funder someone the member may confirm on a per-diem enrolment, and
// `funderCandidates` is the ONE place that says who that is. Nothing else may re-derive it.
import { DomainError, isUuidShape, uuidv7 } from '@zuz/domain';
import type { AuditService } from '../audit/service.ts';
import type { Database, SqlClient } from '../db.ts';
import { iso } from '../dates.ts';
import { noContent, ok, requirePrincipal, route, type Handler } from '../http.ts';
import type { DisplayNameService } from '../me/display-name.ts';
import type { FeatureFlags } from './capabilities.ts';

export const FUNDER_LINK_FLAG = 'wallet.funderLink';
export type CandidateSource = 'membership' | 'funder_invite' | 'institution_link';
export type LinkSource = Exclude<CandidateSource, 'membership'>;
export interface FunderCandidate {
  partyId: string;
  source: CandidateSource;
}
export interface LinkView {
  linkId: string;
  /** The other party of the link: the funder for `asMember`, the member for `asFunder`. */
  otherPartyId: string;
  createdAt: string;
}

const LIST_LIMIT = 100;
const inTx = (tx: SqlClient): Database => ({ query: tx.query, transaction: async (fn) => fn(tx) });

export class FundingLinks {
  private readonly d: { db: Pick<SqlClient, 'query'>; flags: FeatureFlags };
  constructor(d: { db: Pick<SqlClient, 'query'>; flags: FeatureFlags }) {
    this.d = d;
  }

  /**
   * Every party with a funding link to the member (REQ-WAL-014): the funder of a running membership (active, past due or paused,
   * the household's set) and, only while `wallet.funderLink` is on, the funder of an active free link. Never the member; one entry
   * per party, sorted by party id. `source` is `membership` when both exist, else the link's own. Whether the candidate is verified
   * is not read here: T-1362 asks the KYC module per candidate.
   */
  async funderCandidates(memberPartyId: string): Promise<FunderCandidate[]> {
    if (!isUuidShape(memberPartyId)) return [];
    const linksOn = await this.d.flags.isOn(FUNDER_LINK_FLAG);
    const r = await this.d.db.query<{ party_id: string; source: CandidateSource }>(
      `select distinct on (party_id) party_id, source from (
         select funder_party_id as party_id, 'membership' as source, 0 as rank from billing.membership
          where member_party_id = $1 and status in ('active', 'past_due', 'paused')
         union all
         select funder_party_id, source, 1 from billing.funding_link
          where member_party_id = $1 and status = 'active' and $2::boolean
       ) c where party_id <> $1 order by party_id, rank`,
      [memberPartyId, linksOn],
    );
    return r.rows.map((x) => ({ partyId: x.party_id, source: x.source }));
  }

  /**
   * Records an active link inside the caller's transaction. It never runs a statement that can fail on a unique violation, which
   * would abort the caller's whole transaction: the insert is `on conflict do nothing`, then a select answers an existing link.
   * If the competing link ended between the two, the insert is retried once, then the select once more; still nothing is a 409.
   */
  async record(tx: Pick<SqlClient, 'query'>, input: { inviteId: string; memberPartyId: string; funderPartyId: string; source: LinkSource }, now: Date): Promise<{ linkId: string; created: boolean }> {
    if (!isUuidShape(input.memberPartyId) || !isUuidShape(input.funderPartyId) || !isUuidShape(input.inviteId)) throw new DomainError('VALIDATION_FAILED', 'The link needs valid ids');
    if (input.memberPartyId.toLowerCase() === input.funderPartyId.toLowerCase()) throw new DomainError('VALIDATION_FAILED', 'A member cannot be their own funder');
    for (let attempt = 0; attempt < 2; attempt++) {
      const inserted = await tx.query<{ id: string }>(
        `insert into billing.funding_link (id, member_party_id, funder_party_id, source, invite_id, status, created_at) values ($1, $2, $3, $4, $5, 'active', $6)
         on conflict (member_party_id, funder_party_id) where status = 'active' do nothing returning id`,
        [uuidv7(now), input.memberPartyId, input.funderPartyId, input.source, input.inviteId, now],
      );
      if (inserted.rows[0]) return { linkId: inserted.rows[0].id, created: true };
      const found = await tx.query<{ id: string }>(`select id from billing.funding_link where member_party_id = $1 and funder_party_id = $2 and status = 'active'`, [input.memberPartyId, input.funderPartyId]);
      if (found.rows[0]) return { linkId: found.rows[0].id, created: false };
    }
    throw new DomainError('IDEMPOTENCY_CONFLICT', 'The link changed while it was being recorded; try again');
  }

  /**
   * Either party ends an active link. It never touches `org.member.funder_party_id`: a per-diem view the member confirmed outlives the link (Q7).
   * Pass the caller's `tx` to write the audit row in the same transaction. `by` is set only when the link ended now.
   */
  async end(linkId: string, callerPartyId: string, now: Date, tx: Pick<SqlClient, 'query'> = this.d.db): Promise<{ result: 'ended' | 'already' | 'not_found'; by?: 'member' | 'funder' }> {
    if (!isUuidShape(linkId) || !isUuidShape(callerPartyId)) return { result: 'not_found' };
    const ended = await tx.query<{ ended_by: 'member' | 'funder' }>(
      `update billing.funding_link set status = 'ended', ended_at = $3, ended_by = case when member_party_id = $2 then 'member' else 'funder' end
        where id = $1 and status = 'active' and $2 in (member_party_id, funder_party_id) returning ended_by`,
      [linkId, callerPartyId, now],
    );
    if (ended.rows[0]) return { result: 'ended', by: ended.rows[0].ended_by };
    const mine = await tx.query(`select 1 from billing.funding_link where id = $1 and $2 in (member_party_id, funder_party_id)`, [linkId, callerPartyId]);
    return { result: mine.rowCount ? 'already' : 'not_found' };
  }

  /** 404 FEATURE_OFF unless `wallet.funderLink` is on. */
  async requireOn(): Promise<void> {
    if (!(await this.d.flags.isOn(FUNDER_LINK_FLAG))) throw new DomainError('FEATURE_OFF', 'Funding links are not available yet');
  }

  /** The caller's active links in both directions, newest first, at most 100 each. */
  async listFor(partyId: string): Promise<{ asMember: LinkView[]; asFunder: LinkView[] }> {
    if (!isUuidShape(partyId)) return { asMember: [], asFunder: [] };
    const side = async (own: 'member_party_id' | 'funder_party_id', other: 'member_party_id' | 'funder_party_id'): Promise<LinkView[]> => {
      const r = await this.d.db.query<{ id: string; other: string; created_at: string | Date }>(
        `select id, ${other} as other, created_at from billing.funding_link where ${own} = $1 and status = 'active' order by created_at desc, id desc limit ${LIST_LIMIT}`,
        [partyId],
      );
      return r.rows.map((x) => ({ linkId: x.id, otherPartyId: x.other, createdAt: iso(x.created_at) }));
    };
    return { asMember: await side('member_party_id', 'funder_party_id'), asFunder: await side('funder_party_id', 'member_party_id') };
  }
}

/** /funding-links: each side sees and ends its links (T-1371, REQ-WAL-015). Ending never touches a per-diem view already confirmed (Q7). */
export function fundingLinkHandlers(links: FundingLinks, db: Database, displayNames: Pick<DisplayNameService, 'getMany'>, audit: Pick<AuditService, 'record'>): Record<string, Handler> {
  return {
    listFundingLinks: route(async (req) => {
      const p = requirePrincipal(req);
      await links.requireOn();
      const mine = await links.listFor(p.partyId);
      const names = await displayNames.getMany([...mine.asMember, ...mine.asFunder].map((l) => l.otherPartyId));
      const view = (l: LinkView) => {
        const name = names.get(l.otherPartyId)?.displayName;
        return { linkId: l.linkId, ...(name ? { name } : {}), since: l.createdAt };
      };
      return ok({ funders: mine.asMember.map(view), funded: mine.asFunder.map(view) });
    }),
    endFundingLink: route(async (req) => {
      const p = requirePrincipal(req);
      await links.requireOn();
      const id = req.params['id'] ?? '';
      // The end and its audit row commit together: lock order is the link row, then the audit chain.
      const r = await db.transaction(async (tx) => {
        const done = await links.end(id, p.partyId, req.now, tx);
        if (done.result === 'ended') {
          await audit.record({ actorId: p.partyId, actorRole: 'member', action: 'funding_link.ended', subject: id, reason: 'a funding link was ended (REQ-WAL-015)', payload: { by: done.by } }, req.now, inTx(tx));
        }
        return done;
      });
      if (r.result === 'not_found') throw new DomainError('NOT_FOUND', 'Funding link not found');
      return noContent();
    }),
  };
}

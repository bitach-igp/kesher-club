// POST /institutions/{id}/members/{memberId}/funder-link (T-1370, REQ-INS-030, REQ-WAL-015): an institution's finance staff or admin sends the
// roster's parent email ONE sealed sign-up link per enrolment, expiring in 7 days. The parent signs up, accepts (T-1369, T1 needed) and becomes a
// funding-link candidate the member can confirm (T-1362). The link grants candidacy only, so there is no step-up: the address is fixed by the roster.
// The roster address is read inside the transaction and used for the one email; it is never in the request, the answer, the invite row (a hash
// only), a log or the audit. Idempotency keys are scoped to the sending staff party (as `FundingLinkInvites.create`). The one enrolment row is
// locked `for update`, which serialises sends for it; no advisory lock is taken.
import { randomBytes } from 'node:crypto';
import { DomainError, isUuidShape, uuidv7 } from '@zuz/domain';
import type { NotifyPort } from '@zuz/ports';
import type { AuditService } from '../audit/service.ts';
import { LINK_BASE_URL, LINK_INVITE_TTL_MS } from '../billing/funding-link-invites.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import { FUNDER_LINK_FLAG, FundingLinks } from '../billing/funding-links.ts';
import { sha256Url } from '../crypto/hash.ts';
import { iso } from '../dates.ts';
import { isPgError, PG, type Database, type SqlClient } from '../db.ts';
import { created, requireIdempotencyKey, requirePrincipal, route, type Handler } from '../http.ts';
import type { StaffOf } from './ach.ts';

export interface FunderLinkSent {
  status: 'sent';
  expiresAt: string;
}

interface InviteRow {
  kind: string;
  sent_by: string;
  org_member_id: string | null;
  institution_id: string | null;
  expires_at: string | Date;
}

export interface FunderLinkDeps {
  db: Database;
  notify: NotifyPort;
  flags: FeatureFlags;
  audit: Pick<AuditService, 'record'>;
  staffOf: StaffOf;
}

const inTx = (tx: SqlClient): Database => ({ query: tx.query, transaction: async (fn) => fn(tx) });
const notFound = (what: string): DomainError => new DomainError('NOT_FOUND', `${what} not found`);

export class InstitutionFunderLink {
  private readonly d: FunderLinkDeps;
  constructor(d: FunderLinkDeps) {
    this.d = d;
  }

  async send(staffPartyId: string, institutionId: string, memberId: string, key: string, now: Date): Promise<FunderLinkSent> {
    if (!(await this.d.flags.isOn(FUNDER_LINK_FLAG))) throw new DomainError('FEATURE_OFF', 'Funding links are not available yet');
    const staff = await this.d.staffOf(staffPartyId);
    if (!staff || staff.institutionId !== institutionId || (staff.role !== 'finance' && staff.role !== 'admin')) throw notFound('Institution');
    const onRoster = isUuidShape(memberId) && (await this.d.db.query(`select 1 from org.member where id = $1 and institution_id = $2 and status <> 'removed'`, [memberId, institutionId])).rowCount;
    if (!onRoster) throw notFound('Member');
    const target = { memberId, institutionId };

    const replay = await this.byKey(this.d.db, staffPartyId, key);
    if (replay) return this.answer(replay, staffPartyId, target);

    const token = randomBytes(24).toString('base64url');
    let out: { sent: FunderLinkSent; mail?: { to: string; memberName: string; institutionName: string; inviteId: string } };
    try {
      out = await this.d.db.transaction((tx) => this.insert(tx, staffPartyId, staff.role, target, key, token, now));
    } catch (e) {
      if (!isPgError(e, PG.UNIQUE_VIOLATION)) throw e;
      const raced = await this.byKey(this.d.db, staffPartyId, key);
      if (raced) return this.answer(raced, staffPartyId, target);
      throw await this.linkOpen(this.d.db, memberId);
    }
    if (out.mail) {
      await this.d.notify.send(
        { channel: 'email', to: out.mail.to, template: 'funder.link_signup', locale: 'en', data: { memberName: out.mail.memberName, institutionName: out.mail.institutionName, inviteUrl: `${LINK_BASE_URL}${token}` }, category: 'service' },
        `funding-link-invite:${out.mail.inviteId}:1`,
      );
    }
    return out.sent;
  }

  private async insert(
    tx: SqlClient,
    staffPartyId: string,
    role: 'finance' | 'admin' | 'staff',
    t: { memberId: string; institutionId: string },
    key: string,
    token: string,
    now: Date,
  ): Promise<{ sent: FunderLinkSent; mail?: { to: string; memberName: string; institutionName: string; inviteId: string } }> {
    const m = (
      await tx.query<{ status: string; member_party_id: string | null; funder_party_id: string | null; import_id: string | null; row_number: number | null }>(
        'select status, member_party_id, funder_party_id, import_id, row_number from org.member where id = $1 and institution_id = $2 for update',
        [t.memberId, t.institutionId],
      )
    ).rows[0];
    if (!m || m.status === 'removed') throw notFound('Member');
    // A concurrent send of the same key may have landed while this one waited for the row.
    const again = await this.byKey(tx, staffPartyId, key);
    if (again) return { sent: this.answer(again, staffPartyId, t) };
    if ((m.status !== 'verified' && m.status !== 'active') || !m.member_party_id) throw new DomainError('VALIDATION_FAILED', 'The student has not joined yet', { reason: 'not_joined' });
    const row = m.import_id === null || m.row_number === null ? undefined : (await tx.query<{ funder_email: string | null; member_name: string }>('select funder_email, member_name from org.roster_row where import_id = $1 and row_number = $2', [m.import_id, m.row_number])).rows[0];
    const email = row?.funder_email?.trim().toLowerCase();
    if (!row || !email) throw new DomainError('VALIDATION_FAILED', 'The roster has no parent email for this student', { reason: 'no_parent_email' });
    if (m.funder_party_id !== null || (await new FundingLinks({ db: tx, flags: this.d.flags }).funderCandidates(m.member_party_id)).length > 0) {
      throw new DomainError('IDEMPOTENCY_CONFLICT', 'This student already has a funder', { reason: 'has_funder' });
    }
    // An open link past its days no longer counts.
    await tx.query(`update billing.funding_link_invite set status = 'expired' where kind = 'from_institution' and org_member_id = $1 and status = 'open' and expires_at <= $2`, [t.memberId, now]);
    const open = await this.openLink(tx, t.memberId);
    if (open) throw open;
    const id = uuidv7(now);
    const expires = new Date(now.getTime() + LINK_INVITE_TTL_MS);
    await tx.query(
      `insert into billing.funding_link_invite (id, idempotency_key, kind, member_party_id, org_member_id, institution_id, recipient_hash, token_hash, status, expires_at, last_sent_at, sent_by, created_at)
       values ($1, $2, 'from_institution', $3, $4, $5, $6, $7, 'open', $8, $9, $10, $9)`,
      [id, key, m.member_party_id, t.memberId, t.institutionId, sha256Url(email), sha256Url(token), expires, now, staffPartyId],
    );
    await this.d.audit.record(
      { actorId: staffPartyId, actorRole: role === 'admin' ? 'org_admin' : 'org_finance', action: 'institution.funder_link.sent', subject: `institution:${t.institutionId}`, reason: "staff sent the roster's parent a sign-up link (REQ-INS-030)", payload: { enrolmentId: t.memberId } },
      now,
      inTx(tx),
    );
    const inst = (await tx.query<{ name: string }>('select name from org.institution where id = $1', [t.institutionId])).rows[0];
    return { sent: { status: 'sent', expiresAt: iso(expires) }, mail: { to: email, memberName: row.member_name, institutionName: inst?.name ?? '', inviteId: id } };
  }

  /** The stored row if this key sent the same link (same sender, kind and target), else 409. */
  private answer(row: InviteRow, sender: string, t: { memberId: string; institutionId: string }): FunderLinkSent {
    if (row.kind !== 'from_institution' || row.sent_by !== sender || row.org_member_id !== t.memberId || row.institution_id !== t.institutionId) {
      throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key sent a different link');
    }
    return { status: 'sent', expiresAt: iso(row.expires_at) };
  }

  private async byKey(q: Pick<SqlClient, 'query'>, sender: string, key: string): Promise<InviteRow | undefined> {
    return (await q.query<InviteRow>('select kind, sent_by, org_member_id, institution_id, expires_at from billing.funding_link_invite where sent_by = $1 and idempotency_key = $2', [sender, key])).rows[0];
  }

  private async openLink(q: Pick<SqlClient, 'query'>, memberId: string): Promise<DomainError | undefined> {
    const r = (await q.query<{ expires_at: string | Date }>(`select expires_at from billing.funding_link_invite where kind = 'from_institution' and org_member_id = $1 and status = 'open'`, [memberId])).rows[0];
    return r ? new DomainError('IDEMPOTENCY_CONFLICT', 'A sign-up link is already open for this student', { reason: 'link_open', expiresAt: iso(r.expires_at) }) : undefined;
  }

  private async linkOpen(q: Pick<SqlClient, 'query'>, memberId: string): Promise<DomainError> {
    return (await this.openLink(q, memberId)) ?? new DomainError('IDEMPOTENCY_CONFLICT', 'A sign-up link is already open for this student', { reason: 'link_open' });
  }
}

/** POST /institutions/{id}/members/{memberId}/funder-link. */
export function funderLinkHandlers(svc: InstitutionFunderLink): Record<'sendMemberFunderLink', Handler> {
  return {
    sendMemberFunderLink: route(async (req) => {
      const p = requirePrincipal(req);
      return created(await svc.send(p.partyId, req.params['id'] ?? '', req.params['memberId'] ?? '', requireIdempotencyKey(req), req.now));
    }),
  };
}

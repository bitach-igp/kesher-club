// The funder's free invite (T-1368, REQ-WAL-015): a verified funder with no plan and no payment method invites a member by phone
// or email, and the member can later accept (T-1369) to start a funding link (T-1367). The link grants no load, no card control and
// no money view by itself. This is a separate service from the paid invite (`funder-invites.ts`), which stays behind `billing.stripe`;
// nothing here reads a plan, a billing customer or that flag. The token is stored as its hash only; an invite is open for 7 days.
//
// Caps: a per-minute send cap per sender (the shared limiter, T-1377) and rolling 24-hour caps per sender and per sender and contact,
// counted from every status so cancel-and-resend loops count. They are judged under the sender's advisory lock at READ COMMITTED, so
// one sender's concurrent sends serialise and cannot both pass.
import { randomBytes } from 'node:crypto';
import { sha256Url } from '../crypto/hash.ts';
import { DomainError, isUuidShape, uuidv7 } from '@zuz/domain';
import type { NotifyPort } from '@zuz/ports';
import type { CeremonyRateLimiter } from '../auth/rate-limit.ts';
import { iso } from '../dates.ts';
import { isPgError, PG, type Database, type SqlClient } from '../db.ts';
import { created, ok, requireIdempotencyKey, requirePrincipal, route, type Handler } from '../http.ts';
import type { KycService } from '../kyc/service.ts';
import type { DisplayNameService } from '../me/display-name.ts';
import type { FeatureFlags } from './capabilities.ts';
import { FUNDER_LINK_FLAG, type FundingLinks } from './funding-links.ts';

export const LINK_INVITE_TTL_MS = 7 * 86_400_000;
/** Beside `JOIN_BASE_URL`: the member app reads the token from the query. */
export const LINK_BASE_URL = 'https://app.zuz.example/link?token=';
export const INVITES_PER_SENDER_PER_DAY = 20;
export const INVITES_PER_CONTACT_PER_DAY = 3;
const DAY_MS = 86_400_000;
const LIST_LIMIT = 100;
const RATE_CONTEXT = 'billing.funding_link_invite.sender';
const DAILY_DETAIL = 'You have sent the most invites allowed in a day; try again tomorrow';
const PHONE = /^\+[1-9]\d{7,14}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,24}$/i;

export type LinkInviteStatus = 'open' | 'accepted' | 'expired' | 'cancelled';

export interface FundingLinkInvite {
  id: string;
  memberName: string;
  contactKind: 'phone' | 'email';
  /** Masked: "•••• 0101" or "d•••@example.com". */
  contact: string;
  status: LinkInviteStatus;
  expiresAt: string;
  createdAt: string;
}

interface Row {
  id: string;
  idempotency_key: string;
  kind: string;
  sent_by: string;
  member_name: string;
  contact_kind: 'phone' | 'email';
  contact: string;
  status: LinkInviteStatus;
  expires_at: string | Date;
  created_at: string | Date;
}

interface Input {
  memberName: string;
  contactKind: 'phone' | 'email';
  contact: string;
}

const mask = (kind: 'phone' | 'email', c: string): string => (kind === 'phone' ? `•••• ${c.slice(-4)}` : `${c[0]}•••${c.slice(c.indexOf('@'))}`);
/** An open invite past its 7 days reads expired, whether or not a write has marked it yet. */
const statusAt = (r: Pick<Row, 'status' | 'expires_at'>, now: Date): LinkInviteStatus => (r.status === 'open' && new Date(r.expires_at) <= now ? 'expired' : r.status);
const view = (r: Row, now: Date): FundingLinkInvite => ({ id: r.id, memberName: r.member_name, contactKind: r.contact_kind, contact: mask(r.contact_kind, r.contact), status: statusAt(r, now), expiresAt: iso(r.expires_at), createdAt: iso(r.created_at) });

export interface FundingLinkInviteDeps {
  db: Database;
  notify: NotifyPort;
  flags: FeatureFlags;
  displayNames: Pick<DisplayNameService, 'get'>;
  links: FundingLinks;
  kyc: Pick<KycService, 'isApproved'>;
  rate: Pick<CeremonyRateLimiter, 'checkKey'>;
}

export class FundingLinkInvites {
  private readonly d: FundingLinkInviteDeps;
  constructor(d: FundingLinkInviteDeps) {
    this.d = d;
  }

  async create(senderPartyId: string, body: unknown, key: string, now: Date): Promise<FundingLinkInvite> {
    await this.requireOn();
    const input = parse(body);
    const replay = await this.byKey(this.d.db, senderPartyId, key);
    if (replay) return this.replayed(replay, senderPartyId, input, now);
    if (!(await this.d.kyc.isApproved(senderPartyId, 'T1'))) throw new DomainError('FORBIDDEN', 'Sending a funding invite needs your identity verified first (T1)');
    await this.d.rate.checkKey(senderPartyId, RATE_CONTEXT, now, 'Too many invites in a minute; try again shortly');
    const token = randomBytes(24).toString('base64url');
    let outcome: { row: Row; fresh: boolean };
    try {
      outcome = await this.d.db.transaction((tx) => this.insertLocked(tx, senderPartyId, input, key, token, now));
    } catch (e) {
      if (!isPgError(e, PG.UNIQUE_VIOLATION)) throw e;
      const raced = await this.byKey(this.d.db, senderPartyId, key);
      if (raced) return this.replayed(raced, senderPartyId, input, now);
      throw openConflict();
    }
    if (outcome.fresh) await this.send(outcome.row, senderPartyId, token);
    return view(outcome.row, now);
  }

  /** The caller's own invites, newest first. */
  async list(senderPartyId: string, now: Date): Promise<FundingLinkInvite[]> {
    await this.requireOn();
    const r = await this.d.db.query<Row>(`select * from billing.funding_link_invite where kind = 'from_funder' and sent_by = $1 order by created_at desc, id desc limit ${LIST_LIMIT}`, [senderPartyId]);
    return r.rows.map((x) => view(x, now));
  }

  /**
   * The sender's own open invite, ended by one conditional update (no lock: it only narrows, and a concurrent cancel or accept
   * decides by who updates the open row first). Another sender's invite, an institution row and an unknown id answer 404 alike; a
   * decided one, or an open one past its days (which reads expired), 409. A cancelled invite still counts toward the daily caps.
   */
  async cancel(senderPartyId: string, id: string, now: Date): Promise<FundingLinkInvite> {
    await this.requireOn();
    if (!isUuidShape(id)) throw notFound();
    const done = await this.d.db.query<Row>(
      `update billing.funding_link_invite set status = 'cancelled', decided_at = $3 where id = $1 and sent_by = $2 and kind = 'from_funder' and status = 'open' and expires_at > $3 returning *`,
      [id, senderPartyId, now],
    );
    if (done.rows[0]) return view(done.rows[0], now);
    const r = (await this.d.db.query<Row>('select * from billing.funding_link_invite where id = $1', [id])).rows[0];
    if (!r || r.kind !== 'from_funder' || r.sent_by !== senderPartyId) throw notFound();
    throw new DomainError('IDEMPOTENCY_CONFLICT', `This invite is ${statusAt(r, now)}`);
  }

  /** The sender's lock, then the replay re-check, the daily caps, the open-invite check and the insert, in one READ COMMITTED transaction. */
  private async insertLocked(tx: SqlClient, sender: string, input: Input, key: string, token: string, now: Date): Promise<{ row: Row; fresh: boolean }> {
    const lock = await tx.query<{ level: string }>(`select current_setting('transaction_isolation') as level from (select pg_advisory_xact_lock(hashtextextended('funding-link-invite:' || $1::text, 0))) l`, [sender]);
    if (lock.rows[0]?.level !== 'read committed') throw new Error('funding link invites need READ COMMITTED');
    // A concurrent send of the same key may have landed while this one waited for the lock.
    const again = await this.byKey(tx, sender, key);
    if (again) return { row: this.matching(again, sender, input), fresh: false };
    const since = new Date(now.getTime() - DAY_MS);
    const own = await tx.query<{ n: string; oldest: string | Date | null }>(`select count(*) as n, min(created_at) as oldest from billing.funding_link_invite where kind = 'from_funder' and sent_by = $1 and created_at > $2`, [sender, since]);
    const toContact = await tx.query<{ n: string; oldest: string | Date | null }>(`select count(*) as n, min(created_at) as oldest from billing.funding_link_invite where kind = 'from_funder' and sent_by = $1 and contact = $3 and created_at > $2`, [sender, since, input.contact]);
    const blocked: Date[] = [];
    if (Number(own.rows[0]!.n) >= INVITES_PER_SENDER_PER_DAY) blocked.push(new Date(own.rows[0]!.oldest!));
    if (Number(toContact.rows[0]!.n) >= INVITES_PER_CONTACT_PER_DAY) blocked.push(new Date(toContact.rows[0]!.oldest!));
    if (blocked.length > 0) {
      const frees = Math.max(...blocked.map((o) => o.getTime())) + DAY_MS;
      throw new DomainError('RATE_LIMITED', DAILY_DETAIL, { retryAfterSeconds: Math.max(1, Math.ceil((frees - now.getTime()) / 1000)) });
    }
    // An open invite past its days no longer holds the contact.
    await tx.query(`update billing.funding_link_invite set status = 'expired' where kind = 'from_funder' and funder_party_id = $1 and contact = $2 and status = 'open' and expires_at <= $3`, [sender, input.contact, now]);
    const open = await tx.query(`select 1 from billing.funding_link_invite where kind = 'from_funder' and funder_party_id = $1 and contact = $2 and status = 'open'`, [sender, input.contact]);
    if (open.rows.length > 0) throw openConflict();
    const id = uuidv7(now);
    const inserted = await tx.query<Row>(
      `insert into billing.funding_link_invite (id, idempotency_key, kind, funder_party_id, member_name, contact_kind, contact, token_hash, status, expires_at, last_sent_at, sent_by, created_at)
       values ($1, $2, 'from_funder', $3, $4, $5, $6, $7, 'open', $8, $9, $3, $9) returning *`,
      [id, key, sender, input.memberName, input.contactKind, input.contact, sha256Url(token), new Date(now.getTime() + LINK_INVITE_TTL_MS), now],
    );
    return { row: inserted.rows[0]!, fresh: true };
  }

  private replayed(row: Row, sender: string, input: Input, now: Date): FundingLinkInvite {
    return view(this.matching(row, sender, input), now);
  }

  /** The stored row if this key sent the same invite, else 409. */
  private matching(row: Row, sender: string, input: Input): Row {
    if (row.kind !== 'from_funder' || row.sent_by !== sender || row.contact_kind !== input.contactKind || row.contact !== input.contact || row.member_name !== input.memberName) {
      throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key sent a different invite');
    }
    return row;
  }

  private async send(row: Row, sender: string, token: string): Promise<void> {
    const funder = await this.d.displayNames.get(sender);
    await this.d.notify.send(
      { channel: row.contact_kind === 'phone' ? 'sms' : 'email', to: row.contact, template: 'funder.link_invite', locale: 'en', data: { funderName: funder.displayName ?? 'Someone', inviteUrl: `${LINK_BASE_URL}${token}` }, category: 'service' },
      `funding-link-invite:${row.id}:1`,
    );
  }

  private async byKey(q: Pick<SqlClient, 'query'>, sender: string, key: string): Promise<Row | undefined> {
    return (await q.query<Row>('select * from billing.funding_link_invite where sent_by = $1 and idempotency_key = $2', [sender, key])).rows[0];
  }

  private async requireOn(): Promise<void> {
    if (!(await this.d.flags.isOn(FUNDER_LINK_FLAG))) throw new DomainError('FEATURE_OFF', 'Funding links are not available yet');
  }
}

const notFound = (): DomainError => new DomainError('NOT_FOUND', 'Invite not found');
const openConflict = (): DomainError => new DomainError('IDEMPOTENCY_CONFLICT', 'You already have an open invite for this contact: cancel it to send a new one');

/** The body, checked in full: a name, and exactly one of a phone (E.164) or an email. */
function parse(body: unknown): Input {
  const b = (body ?? {}) as Record<string, unknown>;
  const memberName = typeof b['memberName'] === 'string' ? b['memberName'].trim() : '';
  if (!memberName || memberName.length > 80) throw new DomainError('VALIDATION_FAILED', 'memberName must be 1 to 80 characters');
  const phone = typeof b['phone'] === 'string' ? b['phone'].replace(/[\s()-]/g, '') : undefined;
  const email = typeof b['email'] === 'string' ? b['email'].trim().toLowerCase() : undefined;
  if ((phone === undefined) === (email === undefined)) throw new DomainError('VALIDATION_FAILED', 'Give a phone or an email, not both');
  if (phone !== undefined && !PHONE.test(phone)) throw new DomainError('VALIDATION_FAILED', 'phone must be in international form, like +972501234567');
  if (email !== undefined && !EMAIL.test(email)) throw new DomainError('VALIDATION_FAILED', 'email is not an address');
  return { memberName, contactKind: phone !== undefined ? 'phone' : 'email', contact: phone ?? email! };
}

/** /funding-link-invites: the funder's free invite (REQ-WAL-015). */
export function fundingLinkInviteHandlers(invites: FundingLinkInvites): Record<string, Handler> {
  return {
    createFundingLinkInvite: route(async (req) => created(await invites.create(requirePrincipal(req).partyId, req.body, requireIdempotencyKey(req), req.now))),
    cancelFundingLinkInvite: route(async (req) => ok(await invites.cancel(requirePrincipal(req).partyId, req.params['id'] ?? '', req.now))),
    listFundingLinkInvites: route(async (req) => ok({ items: await invites.list(requirePrincipal(req).partyId, req.now) })),
  };
}

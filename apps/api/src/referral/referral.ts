// Referral codes and attribution (T-1110, phase 1 gap analysis). Attribution only: it records which member's code a new member signed
// up with and counts the outcome. It stores and pays no amount, has no tier, and follows one level (a member and the code they used),
// never a chain. Compensation and its compliance are the owner and counsel decision in T-1111.
//
// Any active member may have ONE code. It is 8 characters from a 32-symbol alphabet without look-alikes (A to Z without I and O,
// 2 to 9), drawn from a CSPRNG, unique, stored upper case. Typed or carried codes are normalised by dropping spaces and hyphens
// and upper-casing, so "abcd-efgh" and "ABCDEFGH" are one code.
//
// At sign-up a code may ride on the passkey registration. It is recorded once on the new member in an insert-only row whose unique
// referred_party_id makes the first attribution stand. An unknown, malformed, own or second code, and a flag that is off, all end the
// same way: sign-up goes on, nothing is recorded, and the caller learns nothing about whether the code existed.
// A code is never logged and never echoed in an error; the service has no logger and writes no audit entry.
//
// An ambassador sees counts only: sign-ups, how many of them hold an approved T1 (or higher) identity check, and how many have a
// settled P2P send of their own. Never a referred person's name, phone, amount or id. Behind `growth.referral`.
import { randomBytes } from 'node:crypto';
import { DomainError, uuidv7 } from '@kesher/domain';
import type { IdentityRepository } from '../auth/repository.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import { iso } from '../dates.ts';
import { ok, requirePrincipal, route, type Handler } from '../http.ts';
import { requireStaff } from '../admin/staff-token.ts';

export const REFERRAL_FLAG = 'growth.referral';
export const REFERRAL_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const REFERRAL_CODE_LENGTH = 8;
const FORMAT = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/;
const MAX_TYPED = 32;
const ATTEMPTS = 8;

export type RandomSource = (n: number) => Uint8Array;

/** A fresh code: each character takes the low five bits of one random byte, so all 32 symbols are equally likely. */
export function newReferralCode(random: RandomSource = randomBytes): string {
  const bytes = random(REFERRAL_CODE_LENGTH);
  let out = '';
  for (let i = 0; i < REFERRAL_CODE_LENGTH; i++) out += REFERRAL_ALPHABET[(bytes[i] ?? 0) & 31];
  return out;
}

/** The stored form of what a person typed or a link carried, or undefined when it cannot be a code. Never throws. */
export function normaliseReferralCode(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_TYPED) return undefined;
  const code = raw.replace(/[\s-]/g, '').toUpperCase();
  return FORMAT.test(code) ? code : undefined;
}

export interface ReferralCounts {
  signUps: number;
  verified: number;
  firstTransfer: number;
}

export interface MyReferral extends ReferralCounts {
  code: string | null;
}

export interface AdminReferral extends ReferralCounts {
  code: string;
  ambassadorPartyId: string;
  createdAt: string;
}

interface CountRow {
  sign_ups: number;
  verified: number;
  first_transfer: number;
}

const counts = (r: CountRow | undefined): ReferralCounts => ({ signUps: r?.sign_ups ?? 0, verified: r?.verified ?? 0, firstTransfer: r?.first_transfer ?? 0 });

/** The counts of everything credited to ambassador `a.party_id`: a referred person passes T1 once approved, and has a first transfer once any P2P send of theirs has settled. */
const COUNTS_SQL = `
  count(x.referred_party_id)::int as sign_ups,
  count(x.referred_party_id) filter (where exists (select 1 from identity.kyc_session k where k.party_id = x.referred_party_id and k.status = 'approved'))::int as verified,
  count(x.referred_party_id) filter (where exists (select 1 from ops.transfer t join ops.transfer_event e on e.transfer_id = t.id where t.kind = 'p2p' and t.from_party_id = x.referred_party_id and e.to_state = 'settled'))::int as first_transfer`;

export class ReferralService {
  private readonly db: Database;
  private readonly identity: Pick<IdentityRepository, 'findUser'>;
  private readonly flags: FeatureFlags;
  private readonly random: RandomSource;
  constructor(deps: { db: Database; identity: Pick<IdentityRepository, 'findUser'>; flags: FeatureFlags; random?: RandomSource }) {
    this.db = deps.db;
    this.identity = deps.identity;
    this.flags = deps.flags;
    this.random = deps.random ?? randomBytes;
  }

  async assertOn(partyId: string): Promise<void> {
    if (!(await this.flags.isOn(REFERRAL_FLAG, { partyId }))) throw new DomainError('FEATURE_OFF', 'Referral codes are not available yet');
  }

  /** The caller's code (null until they create one) and what it has brought in. A read creates nothing. */
  async mine(partyId: string): Promise<MyReferral> {
    const r = await this.db.query<CountRow & { code: string | null }>(
      `select c.code, ${COUNTS_SQL}
       from (select $1::uuid as party_id) p
       left join identity.referral_code c on c.party_id = p.party_id
       left join identity.referral_attribution x on x.ambassador_party_id = p.party_id
       group by c.code`,
      [partyId],
    );
    return { code: r.rows[0]?.code ?? null, ...counts(r.rows[0]) };
  }

  /**
   * The member's one code, made on first use. A per-member advisory lock (a bigint key from its own prefix, so it cannot meet the audit
   * chain's two-int4 key or another feature's) is taken first and held to the end of the transaction, and the read after it is a new
   * statement, so under READ COMMITTED it sees what the lock holder committed: two simultaneous first calls end with one code.
   * A stronger isolation level would keep an older snapshot, so it is refused rather than trusted. A code that collides with another
   * member's is drawn again.
   */
  async getOrCreate(partyId: string, now: Date): Promise<string> {
    const user = await this.identity.findUser(partyId);
    if (!user || user.status !== 'active') throw new DomainError('FORBIDDEN', 'Referral codes are for active members');
    return this.db.transaction(async (tx) => {
      const lock = await tx.query<{ level: string }>(`select current_setting('transaction_isolation') as level from (select pg_advisory_xact_lock(hashtextextended('referral-code:' || $1::text, 0))) l`, [partyId]);
      if (lock.rows[0]?.level !== 'read committed') throw new Error('referral code creation needs READ COMMITTED');
      const have = await tx.query<{ code: string }>('select code from identity.referral_code where party_id = $1', [partyId]);
      if (have.rows[0]) return have.rows[0].code;
      for (let i = 0; i < ATTEMPTS; i++) {
        const made = await tx.query<{ code: string }>('insert into identity.referral_code (party_id, code, created_at) values ($1, $2, $3) on conflict do nothing returning code', [partyId, newReferralCode(this.random), now]);
        if (made.rows[0]) return made.rows[0].code;
      }
      throw new Error('could not allocate a referral code');
    });
  }

  /**
   * Credits the new member to the code's owner, once. Called at sign-up and never throws: a flag that is off, a code that is not one,
   * an unknown code, the member's own code, a second code and a database failure all return quietly, so sign-up is never blocked and
   * the caller cannot tell them apart. One statement does the whole write; the unique referred_party_id index settles two
   * simultaneous attributions, and the loser inserts nothing.
   */
  async attribute(referredPartyId: string, raw: unknown, now: Date): Promise<void> {
    try {
      const code = normaliseReferralCode(raw);
      if (!code || !(await this.flags.isOn(REFERRAL_FLAG, { partyId: referredPartyId }))) return;
      await this.db.query(
        `insert into identity.referral_attribution (id, referred_party_id, ambassador_party_id, recorded_at)
         select $1::uuid, $2::uuid, c.party_id, $4::timestamptz from identity.referral_code c where c.code = $3 and c.party_id <> $2::uuid
         on conflict do nothing`,
        [uuidv7(now), referredPartyId, code, now],
      );
    } catch {
      return;
    }
  }

  /** Every code with its counts, newest first, cursor-paged. Ambassadors by party id; nothing about the people they brought in. */
  async list(cursor: string | undefined, limit: number): Promise<{ items: AdminReferral[]; nextCursor?: string }> {
    const after = decodeCursor(cursor);
    const r = await this.db.query<CountRow & { code: string; party_id: string; created_at: string | Date }>(
      `select c.code, c.party_id, c.created_at, ${COUNTS_SQL}
       from identity.referral_code c
       left join identity.referral_attribution x on x.ambassador_party_id = c.party_id
       where ($1::timestamptz is null or (c.created_at, c.code) < ($1::timestamptz, $2::text))
       group by c.code, c.party_id, c.created_at
       order by c.created_at desc, c.code desc
       limit $3`,
      [after?.at ?? null, after?.code ?? null, limit + 1],
    );
    const page = r.rows.slice(0, limit);
    const last = page[page.length - 1];
    const items = page.map((x) => ({ code: x.code, ambassadorPartyId: x.party_id, createdAt: iso(x.created_at), ...counts(x) }));
    return { items, ...(r.rows.length > limit && last ? { nextCursor: encodeCursor({ at: iso(last.created_at), code: last.code }) } : {}) };
  }
}

const encodeCursor = (c: { at: string; code: string }): string => Buffer.from(JSON.stringify(c)).toString('base64url');
function decodeCursor(raw: string | undefined): { at: string; code: string } | undefined {
  if (raw === undefined) return undefined;
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { at?: unknown; code?: unknown };
    if (typeof c.at === 'string' && !Number.isNaN(Date.parse(c.at)) && typeof c.code === 'string' && FORMAT.test(c.code)) return { at: c.at, code: c.code };
  } catch {
    // falls through to the refusal below
  }
  throw new DomainError('VALIDATION_FAILED', 'cursor is not one this API gave out');
}

const PAGE_DEFAULT = 25;
const PAGE_MAX = 100;
function pageSize(raw: string | undefined): number {
  if (raw === undefined) return PAGE_DEFAULT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > PAGE_MAX) throw new DomainError('VALIDATION_FAILED', `limit must be a whole number from 1 to ${PAGE_MAX}`);
  return n;
}

/** The member's two operations and the staff list. Order of checks: bearer, then the flag, then the work. */
export function referralHandlers(svc: ReferralService): Record<string, Handler> {
  return {
    getMyReferral: route(async (req) => {
      const p = requirePrincipal(req);
      await svc.assertOn(p.partyId);
      return ok(await svc.mine(p.partyId));
    }),
    createMyReferralCode: route(async (req) => {
      const p = requirePrincipal(req);
      await svc.assertOn(p.partyId);
      await svc.getOrCreate(p.partyId, req.now);
      return ok(await svc.mine(p.partyId));
    }),
    listAdminReferrals: route(async (req) => {
      const p = requireStaff(req);
      await svc.assertOn(p.partyId);
      return ok(await svc.list(req.query['cursor'], pageSize(req.query['limit'])));
    }),
  };
}

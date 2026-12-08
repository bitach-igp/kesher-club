// Account erasure (T-1261, REQ-WAL-005, REQ-AUTH-005): once an account is `closed`, the member's contact data goes. The work is done by
// identity.erase_closed_party (migration identity/0016), the only way to remove those rows: club_app holds no table-level DELETE. This
// service computes the two replacement values with the PII cipher, calls the function and writes the `account.erased` audit row in the
// SAME transaction, the row only when something was erased, so a crash between the two rolls both back and a retry erases and audits
// exactly once. The audit row names the categories erased, never a value. Behind `phase1.accountErasure` (the caller checks it).
import type { AuditService } from '../audit/service.ts';
import type { PiiCipher } from '../crypto/pii.ts';
import type { Database, SqlClient } from '../db.ts';

export const ERASURE_FLAG = 'phase1.accountErasure';
/** The cipher context of the phone column; the same one the identity repository seals and indexes under. */
const PHONE_CONTEXT = 'identity.user_account.phone';

/** What the function erases, by name, for the audit row. */
export const ERASED_CATEGORIES = ['phone', 'display_name', 'funding_details', 'recipient_profile', 'passkeys', 'devices', 'sessions'] as const;

const inTx = (tx: SqlClient): Database => ({ query: tx.query.bind(tx), transaction: async (fn) => fn(tx) });

interface Deps {
  db: Database;
  pii: PiiCipher;
  audit: AuditService;
}

export class ErasureService {
  private readonly d: Deps;
  constructor(d: Deps) {
    this.d = d;
  }

  /** The tombstone that replaces the phone's blind index: it matches no phone, and is unique per party. */
  tombstone(partyId: string): Buffer {
    return this.d.pii.index(`erased:${partyId}`, PHONE_CONTEXT);
  }

  /**
   * Erases a closed account's contact data and records `account.erased`, in one transaction. Returns false (and writes nothing)
   * when the account was already erased. Throws when the account is not closed: the function refuses.
   */
  async eraseClosed(partyId: string, now: Date): Promise<boolean> {
    const tombstone = this.tombstone(partyId);
    const emptyPhone = this.d.pii.seal('', PHONE_CONTEXT);
    return this.d.db.transaction(async (tx) => {
      const r = await tx.query<{ erased: boolean }>('select identity.erase_closed_party($1::uuid, $2::bytea, $3::bytea) as erased', [partyId, tombstone, emptyPhone]);
      if (r.rows[0]?.erased !== true) return false;
      await this.d.audit.record({ actorId: partyId, actorRole: 'member', action: 'account.erased', subject: partyId, reason: "the closed account's contact data was erased (REQ-WAL-005, REQ-AUTH-005)", payload: { categories: [...ERASED_CATEGORIES] } }, now, inTx(tx));
      return true;
    });
  }
}

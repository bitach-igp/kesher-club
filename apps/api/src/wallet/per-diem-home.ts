// An institution's per-diem home (T-1220, REQ-WAL-002, ADR-019 decision 1, R6): each institution is its own Crowded master, so the home
// chapter of its students' per-diems is the chapter of the institution's OWN US banking entity (T-0650, `holder: 'institution'`), read
// from the link already stored, never guessed. Reads only: no vendor call, no write, no flag. A platform-held institution (a sub-account
// under Zuz's entity) has no home: Crowded question K1 is open and nothing is inferred from it. Zuz's own nonprofit has no special case.
import type { SqlClient } from '../db.ts';
import type { KybGate } from '../institutions/kyb-gate.ts';
import type { InstitutionUsBanking } from '../institutions/us-banking.ts';

/** One part, the grammar of `parseHomeRef` (T-1159): a stored value of another shape is never turned into a home. */
const CHAPTER_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface PerDiemHomeDeps {
  banking: Pick<InstitutionUsBanking, 'account'>;
  kyb: Pick<KybGate, 'allows'>;
  /** The provider of the per-diem binding: a home is only ever handed to the vendor that holds it. */
  provider: string;
}

/** `h:<chapterId>` for the institution's own approved, KYB-open master, or `undefined` (the first failing rule stops the read). */
export function perDiemHome(deps: PerDiemHomeDeps): (institutionId: string, client?: SqlClient) => Promise<string | undefined> {
  return async (institutionId, client) => {
    const a = await deps.banking.account(institutionId, client);
    if (!a) return undefined;
    if (a.holder !== 'institution') return undefined;
    if (a.status !== 'approved') return undefined;
    if (!(await deps.kyb.allows(institutionId, 'us_banking', client))) return undefined;
    if (!a.ref || a.provider !== deps.provider) return undefined;
    if (!CHAPTER_ID.test(a.ref)) return undefined;
    return `h:${a.ref}`;
  };
}

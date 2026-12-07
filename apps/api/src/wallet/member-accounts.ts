// MemberAccountService (T-1162, REQ-WAL-002, ADR-019 decision 1, R6): opens a student's per-diem account ONCE, from the owner details the
// student stored (T-0738), in the institution's own master (T-1220 `perDiemHome`, injected as `homeOf`), behind `wallet.perDiem`.
// Building it opens nothing at a vendor: the flag is off, and the binding and the wiring into app.ts are later cards (T-1192).
//
// `open({ enrolmentId }, now)` runs in ONE transaction that first locks the `org.member` row (`for update`), then reads the refs, calls the
// port and writes the refs, so two processes can never both call `openAccount` for one enrolment (the T-1161 review note). The guard, in order,
// each step before any vendor call or row:
//   1. the flag `wallet.perDiem` and a binding that passes `isMemberAccountPort`: else FEATURE_OFF;
//   2. the enrolment (`org.member`) exists, has a student and is `verified` or `active`: else NOT_FOUND;
//   3. the stored refs: found, they are the answer and nobody is asked;
//   4. the institution's home (`homeOf`): none is FEATURE_OFF, before the owner details are read;
//   5. `eligible(enrolmentId)` (default: refuse, so a minor never gets an account by accident; T-0738 I4, T-0759 question 7);
//   6. the owner details (T-0738's reader): none is 422 `detailsRequired`.
// Then ONE port call under `perdiem-account:{enrolmentId}`. A frozen or closed answer is FEATURE_OFF naming the status and writes no refs. An
// `owner_rejected` answer writes the owner ref only and opens ONE `perdiem_owner_rejected` case (the enrolment id, nothing personal); the
// close-and-reissue (R5) waits on Q63/Q74 and is not built here. Vendor ids live only in ops.external_ref. The refs are the service's answer,
// never an HTTP response body. Nothing here logs, and no error or case payload carries a name, mobile or email.
// The owner reader and `homeOf` run inside the lock: the reader reads through its own connection, so it must not need the locked row.
import { DomainError } from '@zuz/domain';
import { isMemberAccountPort, MemberAccountError, type MemberAccountStatus } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { linkRef, refOf } from '../ops/external-ref.ts';
import { reopenableCase } from './load-cases.ts';
import type { OwnerDetailsReader } from './sub-accounts.ts';

export const PER_DIEM_FLAG = 'wallet.perDiem';
export const PERDIEM_OWNER_REF = 'perdiem_owner';
export const PERDIEM_ACCOUNT_REF = 'perdiem_account';
export const OWNER_REJECTED_CASE = 'perdiem_owner_rejected';
export const perDiemKey = (enrolmentId: string): string => `perdiem-account:${enrolmentId}`;
export const ownerRejectedCaseKey = (enrolmentId: string): string => `perdiem-owner:${enrolmentId}`;

export interface MemberAccountServiceDeps {
  db: Database;
  flags: FeatureFlags;
  /** The funding binding, checked with `isMemberAccountPort`. */
  port: unknown;
  /** The ops.external_ref provider name of the per-diem binding. */
  provider: string;
  /** `perDiemHome({ banking, kyb, provider })` (T-1220): `h:<chapterId>` or `undefined`. Given the transaction's client. */
  homeOf: (institutionId: string, client?: SqlClient) => Promise<string | undefined>;
  owners: OwnerDetailsReader;
  /** Default: nobody is eligible (a minor gets no account). */
  eligible?: (enrolmentId: string) => Promise<boolean>;
}

export interface OpenedPerDiem {
  ownerRef: string;
  /** Absent when the vendor refused the owner. */
  accountRef?: string;
  status: MemberAccountStatus | 'owner_rejected';
  /** False when the refs were already stored and the vendor was not asked. */
  created: boolean;
}

/** The stored per-diem account ref of an enrolment, or `undefined` (none opened, or the owner was rejected). */
export async function perDiemAccountOf(db: SqlClient, enrolmentId: string, provider: string): Promise<string | undefined> {
  return refOf(db, PERDIEM_ACCOUNT_REF, enrolmentId, provider);
}

const NO_HOME = 'Per-diem accounts are not available for this institution yet';

export class MemberAccountService {
  private readonly d: MemberAccountServiceDeps;
  constructor(deps: MemberAccountServiceDeps) {
    this.d = deps;
  }

  async open(input: { enrolmentId: string }, now: Date): Promise<OpenedPerDiem> {
    const { db, provider } = this.d;
    const port = this.d.port;
    if (!(await this.d.flags.isOn(PER_DIEM_FLAG)) || !isMemberAccountPort(port)) throw new DomainError('FEATURE_OFF', 'Per-diem accounts are not enabled yet');
    const { enrolmentId } = input;

    return db.transaction(async (tx) => {
      // The lock: held across the refs read, the port call and the ref writes, so a second process waits and then finds the refs.
      const m = (await tx.query<{ institution_id: string; member_party_id: string | null; status: string }>('select institution_id, member_party_id, status from org.member where id = $1 for update', [enrolmentId])).rows[0];
      if (!m || !m.member_party_id || (m.status !== 'verified' && m.status !== 'active')) throw new DomainError('NOT_FOUND', 'Enrolment not found');

      const ownerRef = await refOf(tx, PERDIEM_OWNER_REF, enrolmentId, provider);
      if (ownerRef) {
        const accountRef = await refOf(tx, PERDIEM_ACCOUNT_REF, enrolmentId, provider);
        return accountRef ? { ownerRef, accountRef, status: 'open', created: false } : { ownerRef, status: 'owner_rejected', created: false };
      }

      const homeRef = await this.d.homeOf(m.institution_id, tx);
      if (!homeRef) throw new DomainError('FEATURE_OFF', NO_HOME);
      if (!this.d.eligible || !(await this.d.eligible(enrolmentId))) throw new DomainError('VALIDATION_FAILED', 'This member cannot have a per-diem account', { eligibilityRequired: true });

      const details = await this.d.owners.read(m.member_party_id);
      if (!details?.owner) throw new DomainError('VALIDATION_FAILED', 'Owner details are needed first', { detailsRequired: true });

      let opened;
      try {
        opened = await port.openAccount({ subjectId: enrolmentId, homeRef, owner: details.owner }, perDiemKey(enrolmentId));
      } catch (e) {
        throw mapPortError(e);
      }

      if (opened.status === 'owner_rejected') {
        await linkRef(tx, { entityType: PERDIEM_OWNER_REF, entityId: enrolmentId, provider, externalId: opened.ownerRef });
        await reopenableCase(tx, { kind: OWNER_REJECTED_CASE, dedupeKey: ownerRejectedCaseKey(enrolmentId), severity: 'medium', payload: { enrolmentId }, now });
        return { ownerRef: opened.ownerRef, status: 'owner_rejected', created: true };
      }
      if (opened.status === 'frozen' || opened.status === 'closed') throw new DomainError('FEATURE_OFF', `Your per-diem account is ${opened.status}`);
      await linkRef(tx, { entityType: PERDIEM_OWNER_REF, entityId: enrolmentId, provider, externalId: opened.ownerRef });
      await linkRef(tx, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolmentId, provider, externalId: opened.accountRef });
      return { ownerRef: opened.ownerRef, accountRef: opened.accountRef, status: opened.status, created: true };
    });
  }
}

/** The mapping recorded in `member-account.ts` (T-1159); fixed text, never the vendor's words. No new code in the closed set. */
function mapPortError(e: unknown): unknown {
  if (!(e instanceof MemberAccountError)) return e;
  switch (e.code) {
    case 'DUPLICATE_MOBILE':
    case 'IDEMPOTENCY_CONFLICT':
      return new DomainError('IDEMPOTENCY_CONFLICT', 'A per-diem account could not be opened for these details');
    case 'PROVIDER_UNAVAILABLE':
      return new DomainError('PROVIDER_UNAVAILABLE', 'Per-diem accounts are unavailable right now. Please try again later.');
    case 'VALIDATION_FAILED':
      return new DomainError('VALIDATION_FAILED', 'The owner details were not accepted');
    case 'UNKNOWN_ACCOUNT':
      return new DomainError('NOT_FOUND', 'Per-diem account not found');
  }
}

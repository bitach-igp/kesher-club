// Home projection source (T-1438, REQ-LED-003; ADR-019 decision 2 part 2 and consequence (b)): an institution's own US checking account as a
// `home` projection account, read through InstitutionBankingPort.account and .transactions. Injected into ProjectionService (T-1437), which
// supplies the flags, the keys, the snapshot and the cursor; this file adds no gate of its own and sends no money.
// - A bank row is mapped by name: the provider's description (untrusted free text) is dropped here and goes no further.
// - The port carries no `available` and no payment ref for a home, so the snapshot stores null and no row has a `paymentRef`.
// - The port's `transactions` bounds are inclusive; the projection window is [from, to). A row at exactly `to` is left for the next window
//   (which starts there) rather than failing this one.
// - A port failure is mapped here to a DomainError with fixed text (ProjectionService maps only MemberAccountError): no description, entity ref
//   or vendor message reaches an error, a case or a log line.
import { DomainError } from '@zuz/domain';
import { InstitutionBankingError, type InstitutionBankingPort } from '@zuz/ports';
import type { Database } from '../db.ts';
import { refOf } from '../ops/external-ref.ts';
import { ensureAccount, type ProjectionRow, type ProjectionSource } from './projection.ts';

/**
 * The ops.external_ref entity type of an institution's US-banking link (the constant is private to institutions/us-banking.ts, which this card
 * does not touch): `entity_id` the institution, `external_id` the provider's entity ref.
 */
export const HOME_LINK_ENTITY = 'institution_us_banking';

function mapHomeError(e: unknown): unknown {
  if (!(e instanceof InstitutionBankingError)) return e;
  if (e.code === 'NOT_FOUND') return new DomainError('NOT_FOUND', 'The bank account is not known');
  if (e.code === 'NOT_APPROVED') return new DomainError('VALIDATION_FAILED', 'The banking account is not ready yet');
  if (e.code === 'VALIDATION_FAILED') return new DomainError('VALIDATION_FAILED', 'The bank listing could not be read');
  if (e.code === 'IDEMPOTENCY_CONFLICT') return new DomainError('IDEMPOTENCY_CONFLICT', 'The bank refused the request as a conflict');
  // PROVIDER_UNAVAILABLE, OUTCOME_UNKNOWN, REJECTED, NOT_CANCELLABLE: nothing was posted, and the read can be retried.
  return new DomainError('PROVIDER_UNAVAILABLE', 'The bank listing could not be read');
}

/** The `home` source over an InstitutionBankingPort. `accountRef` is the provider's entity ref (what `account` and `transactions` take). */
export function homeSource(port: InstitutionBankingPort, provider: string): ProjectionSource {
  return {
    kind: 'home',
    provider,
    async *rows(accountRef, from, to) {
      try {
        for await (const t of port.transactions({ entityRef: accountRef, from, to })) {
          if (t.postedAt.getTime() >= to.getTime()) continue;
          const row: ProjectionRow = { transactionRef: t.transactionRef, kind: t.kind, amount: t.amount, postedAt: t.postedAt };
          yield row;
        }
      } catch (e) {
        throw mapHomeError(e);
      }
    },
    async figures(accountRef) {
      try {
        return { balance: (await port.account(accountRef)).balance };
      } catch (e) {
        throw mapHomeError(e);
      }
    },
  };
}

export interface EnsureHomeAccountInput {
  institutionId: string;
  /** The provider's entity ref of the institution's US-banking link. */
  entityRef: string;
  provider: string;
  market: 'IL' | 'US';
  now: Date;
}

/**
 * The institution's `home` projection account, made once. `entityRef` must be the ref stored for this institution under this provider;
 * an institution with no link, or another ref, is NOT_FOUND and writes nothing. The ref goes through T-1437's `ensureAccount` like any other
 * (so an `h:<part>` ref, or one that is empty, `pa` or has a `|`, is keyed or refused the same way).
 */
export async function ensureHomeAccount(db: Database, i: EnsureHomeAccountInput): Promise<string> {
  const linked = await refOf(db, HOME_LINK_ENTITY, i.institutionId, i.provider);
  if (linked === undefined || linked !== i.entityRef) throw new DomainError('NOT_FOUND', 'The institution has no linked bank account');
  return ensureAccount(db, { kind: 'home', subjectId: i.institutionId, accountRef: linked, provider: i.provider, currency: 'USD', market: i.market, now: i.now });
}

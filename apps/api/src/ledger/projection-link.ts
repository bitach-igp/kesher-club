// linkEntry (T-1441, REQ-LED-003, REQ-WAL-008; ADR-019 decision 2: instruction, then projection).
// A projection row whose bank payment ref is the one a per-diem leg stored against an ops.transfer (entity type `perdiem_payment`, the same provider)
// gets ONE ledger.projection_link naming that transfer. The link never changes the transfer, its state or any journal, and it is route-agnostic:
// whatever instruction stored its payment ref is linked. No match (a vendor-posted row, or an instruction whose ref is not stored yet) writes nothing;
// the next overlapping listing tries again. A link is write-once (`on conflict do nothing`): this file never updates or deletes one.
import type { SqlClient } from '../db.ts';
import { PAYMENT_REF } from '../wallet/per-diem-leg.ts';

export interface LinkEntryInput {
  entryId: string;
  /** The ops.external_ref provider of the bank payment ref (the source's provider). */
  provider: string;
  paymentRef: string;
  now: Date;
}

/** True iff a link was written by this call. */
export async function linkEntry(db: SqlClient, i: LinkEntryInput): Promise<boolean> {
  const r = await db.query(
    `insert into ledger.projection_link (entry_id, transfer_id, linked_at)
     select $1, t.id, $2 from ops.external_ref x join ops.transfer t on t.id = x.entity_id
     where x.entity_type = $3 and x.provider = $4 and x.external_id = $5
     on conflict (entry_id) do nothing`,
    [i.entryId, i.now, PAYMENT_REF, i.provider, i.paymentRef],
  );
  return r.rowCount > 0;
}

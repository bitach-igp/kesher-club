// T-1391 (REQ-PAY-010, send again, server half): the caller's own last recipient context for one recipient, so the wizard can prefill. It
// reads the sender's own sends only (`from_party_id` is the caller, never taken from the request), from ops.transfer, ops.transfer_event and
// the two context tables, and nothing else: never the recipient's status, identity, profile or qualification. The name and the connection are
// the sender's words about another person: untrusted, opened here from their sealed columns, never logged, never echoed. Each field is
// re-checked against today's lists and rules; one that fails, or cannot be opened, is left out and nothing is thrown for it.
import type { PiiCipher } from '../crypto/pii.ts';
import type { Database } from '../db.ts';
import { CONNECTION_MAX, freeText, RECIPIENT_CATEGORIES } from '../identity/recipient-profile.ts';
import { QUALIFICATION_BASES } from './qualification-basis.ts';
import { CONTEXT_COL, NAME_COL, RECIPIENT_NAME_MAX } from './send.ts';

/** The OpenAPI `LastRecipientContext`: each key present only when it still passes today's lists and rules. */
export interface LastRecipientContext {
  recipientName?: string;
  category?: string;
  israelConnection?: string;
  qualificationBasis?: string;
  organizationId?: string;
}

interface Row {
  category: string;
  israel_connection: Uint8Array | null;
  recipient_name: Uint8Array | null;
  qualification_basis: string | null;
  organization_id: string | null;
}

export interface LastRecipientContextDeps {
  db: Database;
  pii: PiiCipher;
  /** The organizations configured now (read at each call, so a removal takes effect at once). */
  organizations?: readonly { id: string }[];
  categories?: readonly string[];
  bases?: readonly string[];
}

export class LastRecipientContextReader {
  private readonly d: LastRecipientContextDeps;
  constructor(d: LastRecipientContextDeps) {
    this.d = d;
  }

  /**
   * The values of `senderPartyId`'s most recently SENT send to `recipientPartyId` that holds both context rows and is past `created`.
   * "Most recently sent": created_at, ties by the create event (the first event of the transfer), never the transfer id and never the
   * latest event, so a held send released later does not beat a newer one. `{}` when there is none or nothing survives.
   */
  async read(senderPartyId: string, recipientPartyId: string): Promise<LastRecipientContext> {
    const r = await this.d.db.query<Row>(
      `select c.category, c.israel_connection, w.recipient_name, w.qualification_basis, w.organization_id
         from ops.transfer t
         join ops.transfer_recipient_context c on c.transfer_id = t.id
         join ops.transfer_send_wizard w on w.transfer_id = t.id
         cross join lateral (select min(e.id) as first_event from ops.transfer_event e where e.transfer_id = t.id) ce
        where t.from_party_id = $1 and t.to_party_id = $2 and t.kind = 'p2p' and t.state <> 'created'
        order by t.created_at desc, ce.first_event desc nulls last
        limit 1`,
      [senderPartyId, recipientPartyId],
    );
    const row = r.rows[0];
    if (!row) return {};
    const categories = this.d.categories ?? RECIPIENT_CATEGORIES;
    const bases = this.d.bases ?? QUALIFICATION_BASES;
    const organizations = this.d.organizations ?? [];
    const name = this.text(row.recipient_name, NAME_COL, 'recipientName', RECIPIENT_NAME_MAX);
    const connection = this.text(row.israel_connection, CONTEXT_COL, 'israelConnection', CONNECTION_MAX);
    return {
      ...(name !== undefined ? { recipientName: name } : {}),
      ...(categories.includes(row.category) ? { category: row.category } : {}),
      ...(connection !== undefined ? { israelConnection: connection } : {}),
      ...(row.qualification_basis !== null && bases.includes(row.qualification_basis) ? { qualificationBasis: row.qualification_basis } : {}),
      ...(row.organization_id !== null && organizations.some((o) => o.id === row.organization_id) ? { organizationId: row.organization_id } : {}),
    };
  }

  /** Opens a sealed text and applies today's rule; undefined for a missing, unopenable, blank or refused one. Nothing is rethrown or logged. */
  private text(sealed: Uint8Array | null, column: string, field: string, max: number): string | undefined {
    if (!sealed) return undefined;
    try {
      return freeText(this.d.pii.open(sealed, column), field, max) ?? undefined;
    } catch {
      return undefined;
    }
  }
}

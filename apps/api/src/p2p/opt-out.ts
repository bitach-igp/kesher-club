// The phone opt-out list (T-1135, phase 1 decision register section C; T-1104 follow-up 2). A stranger whose number was invited can say
// stop; once their number is on this list no invite ever texts it. The list is keyed by the phone's blind index (HMAC-SHA256, T-0024,
// column context `ops.phone_opt_out.phone`) and holds no plain or sealed copy of the number, so it cannot give a number back. It is
// insert-only for the service role (select and insert; no update, delete or truncate), one row per number: recording a number
// twice is a no-op, never a second row.
//
// Who may record one. Two ways in, both here:
//   - `PhoneOptOutService.record(phone, actor, now)`, the internal function. The inbound-SMS card (how a STOP reply reaches us) is out of
//     scope here and will call this with the system actor.
//   - POST /admin/phone-opt-outs, a staff route for the `compliance` role (the role T-1103 uses), with the phone in the BODY (never a
//     URL, so no access log keeps it), behind `phase1.phoneOptOut` (FEATURE_OFF 404 when off; off in production, not a money flag).
//     Each new opt-out writes one hash-chained audit entry (REQ-ADM-001) in the same transaction as the insert, carrying ids only:
//     the opt-out's own id, never the phone or its index. A repeat changes nothing and so audits nothing.
//
// Honouring one is not behind the flag. `isOptedOut` is asked by the invite before it sends any text, whatever the flag says: a number
// that has been recorded is never texted, and switching the recording route off must not start texting people who asked us to stop.
import { DomainError, uuidv7 } from '@kesher/domain';
import type { AuditService } from '../audit/service.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { PiiCipher } from '../crypto/pii.ts';
import type { Database, SqlClient } from '../db.ts';
import { iso } from '../dates.ts';
import { created, ok, route, type Handler, type HttpRequest } from '../http.ts';
import { requireStaff } from '../admin/staff-token.ts';
import { normalisePhone } from './recipients.ts';

export const OPT_OUT_FLAG = 'phase1.phoneOptOut';
export const COMPLIANCE_ROLE = 'compliance';
/** The column the phone is indexed under: the same phone indexes differently in another table (T-0024), so this list joins to none. */
export const OPT_OUT_COLUMN = 'ops.phone_opt_out.phone';
/** The actor an internal caller (the future STOP handler) records under. */
export const SYSTEM_ACTOR = Object.freeze({ partyId: '00000000-0000-7000-8000-000000000000', role: 'system' });

const inTx = (tx: SqlClient): Database => ({ query: tx.query, transaction: async (fn) => fn(tx) });

/** The OpenAPI `PhoneOptOut`: when it was recorded, never the phone. */
export interface PhoneOptOutView {
  id: string;
  recordedAt: string;
}

interface Row {
  id: string;
  recorded_at: string | Date;
}

interface Deps {
  db: Database;
  pii: PiiCipher;
  audit: AuditService;
}

export class PhoneOptOutService {
  private readonly d: Deps;
  constructor(d: Deps) {
    this.d = d;
  }

  /** The list's key for a phone already in international form. */
  indexOf(phone: string): Buffer {
    return this.d.pii.index(phone, OPT_OUT_COLUMN);
  }

  /** True when this number is on the list. Honoured whatever the flag says. `db` may be a transaction. */
  async isOptedOut(phone: string, db: Pick<Database, 'query'> = this.d.db): Promise<boolean> {
    const r = await db.query('select 1 from ops.phone_opt_out where phone_index = $1', [this.indexOf(phone)]);
    return r.rows.length > 0;
  }

  /**
   * Puts a number on the list. `phone` is read as the invite reads it (spaces, dashes and brackets stripped, international form or
   * VALIDATION_FAILED). Returns the row and whether this call made it; a number already on the list returns its row with `recorded:
   * false`, writes nothing and audits nothing. The row and its audit entry commit together.
   */
  async record(rawPhone: string, by: { partyId: string; role: string }, now: Date): Promise<PhoneOptOutView & { recorded: boolean }> {
    const phone = normalisePhone(rawPhone);
    const index = this.indexOf(phone);
    return this.d.db.transaction(async (tx) => {
      const id = uuidv7(now);
      const made = await tx.query<Row>(
        'insert into ops.phone_opt_out (id, phone_index, recorded_by_party_id, recorded_at) values ($1, $2, $3, $4) on conflict (phone_index) do nothing returning id, recorded_at',
        [id, index, by.partyId, now],
      );
      const fresh = made.rows[0];
      if (!fresh) {
        const there = (await tx.query<Row>('select id, recorded_at from ops.phone_opt_out where phone_index = $1', [index])).rows[0]!;
        return { id: there.id, recordedAt: iso(there.recorded_at), recorded: false };
      }
      // Ids only: the opt-out's own id is the subject. Never the phone, its index, or anything that leads to either.
      await this.d.audit.record({ actorId: by.partyId, actorRole: by.role, action: 'phone_opt_out.record', subject: id, reason: 'phone opt-out recorded', payload: { optOutId: id } }, now, inTx(tx));
      return { id, recordedAt: iso(fresh.recorded_at), recorded: true };
    });
  }
}

/** Reads `{ phone }` and nothing else: another field is refused, and no message quotes the number. */
function parseBody(body: unknown): string {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new DomainError('VALIDATION_FAILED', 'send { phone }', { field: 'phone' });
  const b = body as Record<string, unknown>;
  for (const k of Object.keys(b)) if (k !== 'phone') throw new DomainError('VALIDATION_FAILED', 'unknown field; send phone only', { field: k.slice(0, 40) });
  if (typeof b['phone'] !== 'string') throw new DomainError('VALIDATION_FAILED', 'phone must be in international form, like +972501234567', { field: 'phone' });
  return b['phone'];
}

const compliance = (req: HttpRequest) => requireStaff(req, COMPLIANCE_ROLE);

/** Order of checks: the staff token and its compliance role, then the flag, then the body. */
export function phoneOptOutHandlers(svc: PhoneOptOutService, flags: FeatureFlags): Record<string, Handler> {
  return {
    recordAdminPhoneOptOut: route(async (req) => {
      const p = compliance(req);
      if (!(await flags.isOn(OPT_OUT_FLAG, { partyId: p.partyId }))) throw new DomainError('FEATURE_OFF', 'Phone opt-outs are not enabled yet');
      const r = await svc.record(parseBody(req.body), { partyId: p.partyId, role: COMPLIANCE_ROLE }, req.now);
      const view: PhoneOptOutView = { id: r.id, recordedAt: r.recordedAt };
      return r.recorded ? created(view) : ok(view);
    }),
  };
}

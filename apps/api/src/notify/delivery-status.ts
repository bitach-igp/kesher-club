// Delivery status store (T-1414, T-1154 D1 to D3): one `ops.notify_delivery` row per sent message, keyed by our own uuidv7 `message_ref`. The vendor's message id lives only in
// `ops.external_ref` (entity type `notify_message`); the row holds no recipient, address, phone number or payload. Precedence: failed over sent over queued, an equal rank never
// rewrites (the first failure code stands, a replay is a no-op), so out-of-order events are harmless.
import { DomainError, uuidv7 } from '@zuz/domain';
import type { Delivery, Market } from '@zuz/ports';
import type { Database, SqlClient } from '../db.ts';

export const NOTIFY_MESSAGE_REF = 'notify_message';

/** The channels `ops.notify_delivery.channel` allows (migration 0049). */
const STORED_CHANNELS: readonly Delivery['channel'][] = ['email', 'sms'];

type Status = Delivery['status'];
type FailureCode = NonNullable<Delivery['failureCode']>;

export interface DeliveryRecord {
  provider: string;
  vendorMessageId: string;
  channel: Delivery['channel'];
  status: Status;
  failureCode?: FailureCode | undefined;
  occurredAt: Date;
  now: Date;
}

export class DeliveryStatusStore {
  private readonly db: Database;
  private readonly market: Market;
  constructor(db: Database, market: Market) {
    this.db = db;
    this.market = market;
  }

  /**
   * Resolves or mints the message ref, then upserts the status, in one transaction. The ref is an insert with `on conflict (provider, external_id) do nothing` and a select in a
   * SECOND statement: under read committed a statement reads one snapshot, so a single CTE would not see a concurrent winner's row (round 1). The upsert is ONE statement whose
   * `where` re-checks the rank after waiting on a concurrent upsert.
   */
  async record(r: DeliveryRecord): Promise<{ messageRef: string }> {
    if ((r.status === 'failed') !== (r.failureCode !== undefined)) throw new DomainError('VALIDATION_FAILED', 'A failed delivery carries a failure code; no other status does');
    // The table's check allows email and sms only; the port's Channel also has push and whatsapp, which have no delivery events (T-1426 review).
    if (!STORED_CHANNELS.includes(r.channel)) throw new DomainError('VALIDATION_FAILED', 'Delivery status is stored for the email and sms channels only');
    return this.db.transaction(async (tx: SqlClient) => {
      await tx.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ($1, $2, $3, $4) on conflict (provider, external_id) do nothing`, [
        NOTIFY_MESSAGE_REF,
        uuidv7(r.now),
        r.provider,
        r.vendorMessageId,
      ]);
      const ref = await tx.query<{ entity_id: string }>(`select entity_id from ops.external_ref where entity_type = $1 and provider = $2 and external_id = $3`, [NOTIFY_MESSAGE_REF, r.provider, r.vendorMessageId]);
      const messageRef = ref.rows[0]?.entity_id;
      if (!messageRef) throw new Error('notify_message ref missing after insert');
      await tx.query(
        `insert into ops.notify_delivery (message_ref, provider, channel, status, failure_code, occurred_at, updated_at, market) values ($1, $2, $3, $4, $5, $6, $7, $8)
         on conflict (message_ref) do update set status = excluded.status, failure_code = excluded.failure_code, occurred_at = excluded.occurred_at, updated_at = excluded.updated_at
         where (case ops.notify_delivery.status when 'failed' then 3 when 'sent' then 2 else 1 end) < (case excluded.status when 'failed' then 3 when 'sent' then 2 else 1 end)`,
        [messageRef, r.provider, r.channel, r.status, r.failureCode ?? null, r.occurredAt, r.now, this.market],
      );
      return { messageRef };
    });
  }

  /** The latest status of the vendor's message, as the notify port's `Delivery` (`messageId` is the vendor id asked for), or undefined when nothing was recorded. */
  async latest(provider: string, vendorMessageId: string): Promise<Delivery | undefined> {
    const r = await this.db.query<{ channel: Delivery['channel']; status: Status; failure_code: FailureCode | null }>(
      `select d.channel, d.status, d.failure_code from ops.external_ref x join ops.notify_delivery d on d.message_ref = x.entity_id where x.entity_type = $1 and x.provider = $2 and x.external_id = $3`,
      [NOTIFY_MESSAGE_REF, provider, vendorMessageId],
    );
    const d = r.rows[0];
    return d ? { messageId: vendorMessageId, channel: d.channel, status: d.status, ...(d.failure_code ? { failureCode: d.failure_code } : {}) } : undefined;
  }

  /** The reads of one provider, for the adapters (T-1427). */
  forProvider(provider: string): { latest(messageId: string): Promise<Delivery | undefined> } {
    return { latest: (messageId) => this.latest(provider, messageId) };
  }
}

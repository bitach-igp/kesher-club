// Durable auth-event outbox and its consumer (T-1127, REQ-AUTH-008). Every sign-in method (passkey, Apple/Google, staff SSO) emits
// `new_device_sign_in` here BEFORE it writes the device row: the event is an insert-only ops.auth_event row keyed by party and device,
// so a failure after the emit leaves the device unknown and the retry emits again (the key makes it one row), and a session can never
// exist without its event. The worker's `auth-event-deliver` sends each undelivered event to the member's OTHER devices through the
// notify port (category security, one idempotency key per event and device) and records one ops.auth_event_delivery row; a provider
// failure leaves the event undelivered for the next run. The event body holds no IdP claim: type, party, device id and time only.
// The alert's copy and channel are a messaging card; this slice pushes the security template to the devices that have a push token.
import { uuidv7 } from '@zuz/domain';
import { NotifyError, type NotifyPort } from '@zuz/ports';
import { sha256Url } from '../crypto/hash.ts';
import type { Database, SqlClient } from '../db.ts';
import type { IdentityRepository } from './repository.ts';

export type AuthEvent = { type: 'new_device_sign_in'; partyId: string; deviceId: string; at: string } | { type: 'passkey_added'; partyId: string; deviceId: string; at: string };

/** Where a sign-in puts its event. `emit` resolves only once the event is durable; a replay of the same event is a no-op. */
export interface AuthEventSink {
  emit(event: AuthEvent): Promise<void>;
}

/** A new device alerts once per party and device; an added passkey once per party, device and time. */
export function authEventKey(e: AuthEvent): string {
  return e.type === 'new_device_sign_in' ? `new_device_sign_in:${e.partyId}:${e.deviceId}` : `passkey_added:${e.partyId}:${e.deviceId}:${e.at}`;
}

export const AUTH_EVENT_TEMPLATES: Readonly<Record<AuthEvent['type'], string>> = { new_device_sign_in: 'security.new_device_sign_in', passkey_added: 'security.passkey_added' };
/** The consumer's cycle; a security alert goes out within a minute. */
export const AUTH_EVENT_CYCLE_MS = 30_000;
/** An event older than this is not sent any more: a week-old "new device" alert tells the member nothing they can still act on. */
export const AUTH_EVENT_WINDOW_MS = 7 * 86_400_000;

interface EventRow {
  id: string;
  type: AuthEvent['type'];
  party_id: string;
  device_id: string;
  occurred_at: string | Date;
}
const toEvent = (r: EventRow): AuthEvent => ({ type: r.type, partyId: r.party_id, deviceId: r.device_id, at: new Date(r.occurred_at).toISOString() });

/** The production sink: one insert per event, `on conflict (key) do nothing`. */
export class AuthEventOutbox implements AuthEventSink {
  private readonly db: SqlClient;
  constructor(db: SqlClient) {
    this.db = db;
  }

  async emit(e: AuthEvent): Promise<void> {
    await this.db.query('insert into ops.auth_event (id, key, type, party_id, device_id, occurred_at) values ($1, $2, $3, $4, $5, $6) on conflict (key) do nothing', [uuidv7(), authEventKey(e), e.type, e.partyId, e.deviceId, e.at]);
  }

  /** A party's events in time order (support and tests). */
  async list(partyId: string): Promise<AuthEvent[]> {
    const r = await this.db.query<EventRow>('select id, type, party_id, device_id, occurred_at from ops.auth_event where party_id = $1 order by occurred_at, created_at', [partyId]);
    return r.rows.map(toEvent);
  }
}

/** A unit-test sink with the outbox's key semantics. Never wired in the app: it keeps nothing across a restart. */
export class MemoryAuthEvents implements AuthEventSink {
  readonly items: AuthEvent[] = [];
  private readonly keys = new Set<string>();
  async emit(e: AuthEvent): Promise<void> {
    const key = authEventKey(e);
    if (this.keys.has(key)) return;
    this.keys.add(key);
    this.items.push(e);
  }
}

export interface AuthEventDeliveryDeps {
  db: Database;
  identity: Pick<IdentityRepository, 'listDevices'>;
  /** Resolved per run, so a binding that fails to build fails only this job. */
  notify: () => NotifyPort;
  clock: { now(): Date };
}

export interface AuthEventDeliveryResult {
  delivered: number;
  failed: number;
  /** Error class names only, never a message (it may carry a recipient). */
  errorClasses: string[];
}

/** A recipient the provider will never take: skipped, not retried. */
const permanent = (e: unknown): boolean => e instanceof NotifyError && (e.code === 'VALIDATION_FAILED' || e.code === 'UNSUPPORTED_CHANNEL');

export class AuthEventDelivery {
  private readonly d: AuthEventDeliveryDeps;
  constructor(deps: AuthEventDeliveryDeps) {
    this.d = deps;
  }

  /** Delivers up to `limit` undelivered events of the window, oldest first (at least once; the notify key makes a resend a no-op). */
  async run(limit = 100): Promise<AuthEventDeliveryResult> {
    const now = this.d.clock.now();
    const rows = await this.d.db.query<EventRow>(
      `select e.id, e.type, e.party_id, e.device_id, e.occurred_at from ops.auth_event e
       where e.occurred_at > $1 and not exists (select 1 from ops.auth_event_delivery d where d.event_id = e.id)
       order by e.occurred_at, e.created_at limit $2`,
      [new Date(now.getTime() - AUTH_EVENT_WINDOW_MS).toISOString(), limit],
    );
    const out: AuthEventDeliveryResult = { delivered: 0, failed: 0, errorClasses: [] };
    for (const row of rows.rows) {
      try {
        const recipients = await this.deliver(row.id, toEvent(row));
        await this.d.db.query('insert into ops.auth_event_delivery (event_id, recipients, delivered_at) values ($1, $2, $3) on conflict (event_id) do nothing', [row.id, recipients, this.d.clock.now().toISOString()]);
        out.delivered += 1;
      } catch (e) {
        out.failed += 1;
        const cls = e instanceof Error ? e.name : typeof e;
        if (!out.errorClasses.includes(cls)) out.errorClasses.push(cls);
      }
    }
    return out;
  }

  /** Sends the alert to every other device of the member with a push token; the device that signed in is never told about itself. */
  private async deliver(eventId: string, e: AuthEvent): Promise<number> {
    const port = this.d.notify();
    const targets = (await this.d.identity.listDevices(e.partyId)).filter((d) => d.deviceId !== e.deviceId && d.pushToken);
    let sent = 0;
    for (const t of targets) {
      try {
        const delivery = await port.send({ channel: 'push', to: t.pushToken!, template: AUTH_EVENT_TEMPLATES[e.type], locale: 'en', data: { at: e.at }, category: 'security' }, `auth-event:${eventId}:${sha256Url(t.deviceId).slice(0, 22)}`);
        if (delivery.status !== 'failed') sent += 1;
      } catch (err) {
        if (!permanent(err)) throw err;
      }
    }
    return sent;
  }
}

// T-1105 (REQ-PAY-001, enabling; phase 1 gap 4c): the send carries an optional `recipientContext` { category, israelConnection }: who
// the sender says the recipient is. It is stored in its own insert-only table keyed by the transfer id, sealed at rest, never on the
// transfer or the journal. Rules under test: a replay under the key adds no second row and keeps the FIRST context (the existing send
// also keeps the first amount: a replay returns the transfer it made); a failed store neither loses nor doubles the payment (the
// transfer waits in `created`, nothing moved, and the same key finishes it); the context is required only with the flag on and the
// amount at or over the configured per-currency threshold; with the flag off a supplied context is ignored without a word (not
// validated, not stored, not echoed); validation answers VALIDATION_FAILED with the field and never the text; only the sender sees
// the context, in the send's own answer. The recipient's profile (T-1101) is private and is never read here.
import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { money } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice, type NotifySimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { RECIPIENT_CATEGORIES } from '../identity/recipient-profile.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { runLoad } from '../wallet/loads.ts';
import { RECIPIENT_CONTEXT_FLAG } from './send.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
let signingKey: Awaited<ReturnType<typeof generateSigningKey>>;
const NOW = new Date('2026-11-10T09:00:00Z');
const THRESHOLD_ILS = 20_000n; // ₪200
let contextFlag = true;
const thresholds: { ILS?: bigint } = { ILS: THRESHOLD_ILS };

interface Member {
  partyId: string;
  phone: string;
  access: string;
  stepUp: string;
}

async function register(phone: string): Promise<Member> {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa', response: await device.register(r1.options!) });
  const access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  const stepUp = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
  const session = await s.kyc.start(principal.partyId, 'T1', `kyc-${principal.partyId}`, NOW);
  await dispatch(app, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-kyc-${principal.partyId}`, sessionId: session.sessionId, status: 'approved' }), now: NOW });
  return { partyId: principal.partyId, phone, access, stepUp };
}

const send = (from: Member, body: Record<string, unknown>, key: string) => dispatch(app, { method: 'POST', url: '/v1/transfers', headers: { authorization: `Bearer ${from.access}`, 'idempotency-key': key, 'x-step-up': from.stepUp }, rawBody: JSON.stringify(body), now: NOW });
const ils = (minor: string) => ({ minor, currency: 'ILS' });
const usd = (minor: string) => ({ minor, currency: 'USD' });
const fund = (m: Member, minor: bigint, currency: 'ILS' | 'USD' = 'ILS') => runLoad(app.services.loads, { payerPartyId: m.partyId, memberPartyId: m.partyId, method: 'card', amount: money(minor, currency), paymentMethodId: 'pm_ok' }, `fund-${m.partyId}-${currency}-${minor}`, NOW);
const available = async (partyId: string, currency: 'ILS' | 'USD' = 'ILS') => (await app.services.accounts.purses(partyId)).find((p) => p.currency === currency)!.available.minor;
const count = async (sql: string, args: unknown[] = []) => (await db.query<{ n: number }>(sql, args)).rows[0]!.n;
const contextRows = (key: string) => db.query<{ category: string; israel_connection: Uint8Array | null }>(`select c.category, c.israel_connection from ops.transfer_recipient_context c join ops.transfer t on t.id = c.transfer_id where t.idempotency_key = $1`, [key]);
const transfersWith = (key: string) => count(`select count(*)::int as n from ops.transfer where idempotency_key = $1`, [key]);
const journalsOf = (key: string) => count(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [`${key}:settle`]);
const context = (category = 'lone_soldier', israelConnection: string | undefined = 'Serving in the IDF since 2025') => ({ category, ...(israelConnection === undefined ? {} : { israelConnection }) });

let a: Member;
let b: Member;
let n = 0;
const fresh = () => `ctx-key-${++n}-${Math.random().toString(36).slice(2, 8)}`;

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  signingKey = await generateSigningKey();
  const base = { db, registry: host.registry, market: 'IL' as const, signingKey, issuer: 'https://api.zuz.example', clock: () => NOW };
  // One app (a step-up token belongs to the process that issued it); the flag and the threshold are switched under it.
  const flags = new StaticFlags(undefined, { 'wallet.enabled': true, 'p2p.enabled': true });
  app = createApp({ ...base, flags: { isOn: (k) => (k === RECIPIENT_CONTEXT_FLAG ? contextFlag : flags.isOn(k)), keys: () => flags.keys() }, recipientContextThresholds: thresholds });
  a = await register('+972501105001');
  b = await register('+972501105002');
  // The monthly caps are not under test here: lift them so many sends fit in one test month.
  await db.query('update ops.risk_limit set p2p_monthly_minor = 100000000000');
  await fund(a, 400_000n);
  await fund(a, 100_000n, 'USD');
}, 60_000);
afterAll(async () => db.close());

describe('recipientContext on POST /transfers', () => {
  it('stores the context beside the transfer, sealed, and answers it to the sender; the journal and the transfer row never carry it', async () => {
    const key = fresh();
    const text = 'Serving in the IDF since 2025 — קשר לישראל';
    const r = await send(a, { toPartyId: b.partyId, amount: ils('5000'), recipientContext: context('lone_soldier', ` ${text} `) }, key);
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ id: expect.any(String), state: 'settled', amount: ils('5000'), recipientContext: { category: 'lone_soldier', israelConnection: text } });
    const rows = (await contextRows(key)).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.category).toBe('lone_soldier');
    // Sealed at rest: the bytes are not the text, in any encoding the cipher could leave it in.
    expect(Buffer.from(rows[0]!.israel_connection!).toString('utf8')).not.toContain('IDF');
    expect(Buffer.from(rows[0]!.israel_connection!).toString('latin1')).not.toContain('IDF');
    // The ledger and the transfer are untouched by it.
    const t = (await app.services.transfers.byKey(key))!;
    expect(JSON.stringify(t, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toContain('IDF');
    const journal = await db.query<{ metadata: unknown; idempotency_key: string }>(`select metadata, idempotency_key from ledger.journal where transfer_id = $1`, [t.id]);
    expect(JSON.stringify(journal.rows)).not.toContain('IDF');
    expect(JSON.stringify(journal.rows)).not.toContain('lone_soldier');
    expect(await count(`select count(*)::int as n from ledger.journal where transfer_id = $1`, [t.id])).toBe(1);
    // The statement is optional inside the context; the category alone is enough.
    const k2 = fresh();
    const r2 = await send(a, { toPartyId: b.partyId, amount: ils('1000'), recipientContext: { category: 'rabbi' } }, k2);
    expect(r2.body).toEqual({ id: expect.any(String), state: 'settled', amount: ils('1000'), recipientContext: { category: 'rabbi' } });
    expect((await contextRows(k2)).rows[0]!.israel_connection).toBeNull();
  });

  it('every category of the closed set is accepted, and the migration lists exactly that set', async () => {
    for (const category of RECIPIENT_CATEGORIES) {
      const key = fresh();
      expect((await send(a, { toPartyId: b.partyId, amount: ils('100'), recipientContext: { category } }, key)).status).toBe(201);
      expect((await contextRows(key)).rows[0]!.category).toBe(category);
    }
    // T-1197: 0037 holds the nine; 0045 replaces its check and the invite table's with the ten.
    const sql = fs.readFileSync(new URL('../../../../db/migrations/ledger/0045_recipient_category_camper.sql', import.meta.url), 'utf8');
    const lists = [...sql.matchAll(/category in \(([^)]*)\)/g)].map((m) => m[1]!.split(',').map((x) => x.trim().replace(/'/g, '')));
    expect(lists).toHaveLength(2);
    for (const listed of lists) expect(listed).toEqual([...RECIPIENT_CATEGORIES]);
  });

  it('T-1197 (TST-PAY-009): a send with camper is stored and read back; astronaut is 422 and stores nothing', async () => {
    const key = fresh();
    const ok = await send(a, { toPartyId: b.partyId, amount: ils('5000'), recipientContext: { category: 'camper' } }, key);
    expect(ok).toMatchObject({ status: 201, body: { recipientContext: { category: 'camper' } } });
    expect((await contextRows(key)).rows[0]!.category).toBe('camper');
    const bad = fresh();
    const r = await send(a, { toPartyId: b.partyId, amount: ils('5000'), recipientContext: { category: 'astronaut' } }, bad);
    expect(r).toMatchObject({ status: 422, body: { code: 'VALIDATION_FAILED', field: 'recipientContext.category' } });
    expect((await contextRows(bad)).rows).toEqual([]);
  });

  it('a replay under the same key returns the same transfer and adds no second row, even when two arrive at once', async () => {
    const key = fresh();
    const body = { toPartyId: b.partyId, amount: ils('1500'), recipientContext: context() };
    const [r1, r2] = await Promise.all([send(a, body, key), send(a, body, key)]);
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    const r3 = await send(a, body, key);
    expect((r2.body as { id: string }).id).toBe((r1.body as { id: string }).id);
    expect(r3.body).toEqual({ ...(r1.body as object), state: 'settled' });
    expect((await contextRows(key)).rows).toHaveLength(1);
    expect(await transfersWith(key)).toBe(1);
    expect(await journalsOf(key)).toBe(1);
  });

  it('a replay with a DIFFERENT context keeps the first, as a replay with a different amount keeps the first transfer', async () => {
    const key = fresh();
    const first = await send(a, { toPartyId: b.partyId, amount: ils('1200'), recipientContext: context('soldier', 'first words') }, key);
    const again = await send(a, { toPartyId: b.partyId, amount: ils('1200'), recipientContext: context('rabbi', 'other words') }, key);
    expect(again.status).toBe(201);
    expect((again.body as { id: string }).id).toBe((first.body as { id: string }).id);
    expect((again.body as { recipientContext: unknown }).recipientContext).toEqual({ category: 'soldier', israelConnection: 'first words' });
    expect((await contextRows(key)).rows).toHaveLength(1);
    // A replay that carries none answers the stored one; a replay that adds one to a send that had none adds nothing.
    expect(((await send(a, { toPartyId: b.partyId, amount: ils('1200') }, key)).body as { recipientContext: unknown }).recipientContext).toEqual({ category: 'soldier', israelConnection: 'first words' });
    const bare = fresh();
    await send(a, { toPartyId: b.partyId, amount: ils('1200') }, bare);
    const late = await send(a, { toPartyId: b.partyId, amount: ils('1200'), recipientContext: context() }, bare);
    expect(late.body).toEqual({ id: expect.any(String), state: 'settled', amount: ils('1200') });
    expect((await contextRows(bare)).rows).toHaveLength(0);
  });

  it('a failed store neither loses nor doubles the payment: the transfer waits in created with nothing moved, and the same key finishes it with its context', async () => {
    const key = fresh();
    const body = { toPartyId: b.partyId, amount: ils('2500'), recipientContext: context('volunteer', 'helping in Sderot') };
    const before = { a: await available(a.partyId), b: await available(b.partyId) };
    const spy = vi.spyOn(app.services.p2p, 'storeContext').mockRejectedValueOnce(new Error('connection lost'));
    const failed = await send(a, body, key);
    spy.mockRestore();
    expect(failed.status).toBeGreaterThanOrEqual(500);
    expect(JSON.stringify(failed.body)).not.toContain('Sderot');
    expect((await app.services.transfers.byKey(key))!.state).toBe('created');
    expect(await journalsOf(key)).toBe(0);
    expect(await available(a.partyId)).toBe(before.a);
    expect((await contextRows(key)).rows).toHaveLength(0);
    const retry = await send(a, body, key);
    expect(retry.status).toBe(201);
    expect(retry.body).toMatchObject({ state: 'settled', recipientContext: { category: 'volunteer', israelConnection: 'helping in Sderot' } });
    expect(await available(a.partyId)).toBe(before.a - 2_500n);
    expect(await available(b.partyId)).toBe(before.b + 2_500n);
    expect(await journalsOf(key)).toBe(1);
    expect(await transfersWith(key)).toBe(1);
    expect((await contextRows(key)).rows).toHaveLength(1);
  });

  it('refuses a bad context as VALIDATION_FAILED naming the field, never the text, and creates nothing', async () => {
    const bad: [string, unknown, string][] = [
      ['an unknown category', { category: 'astronaut' }, 'recipientContext.category'],
      ['a missing category', { israelConnection: 'secret-words-1' }, 'recipientContext.category'],
      ['a non-text statement', { category: 'rabbi', israelConnection: 42 }, 'recipientContext.israelConnection'],
      ['a control character', { category: 'rabbi', israelConnection: 'secret-words-2\u0007' }, 'recipientContext.israelConnection'],
      ['a line break', { category: 'rabbi', israelConnection: 'secret-words-3\nsecond line' }, 'recipientContext.israelConnection'],
      ['a bidi override', { category: 'rabbi', israelConnection: 'secret-words-4‮evil' }, 'recipientContext.israelConnection'],
      ['a zero-width character', { category: 'rabbi', israelConnection: 'secret​-words-5' }, 'recipientContext.israelConnection'],
      ['281 characters', { category: 'rabbi', israelConnection: `secret-words-6${'x'.repeat(267)}` }, 'recipientContext.israelConnection'],
      ['an unknown key', { category: 'rabbi', 'secret-words-7-a-very-long-key-name-over-forty-characters': 'x' }, 'recipientContext.<unknown>'],
      ['not an object', 'secret-words-8', 'recipientContext'],
      ['an array', ['secret-words-9'], 'recipientContext'],
    ];
    for (const [label, ctx, field] of bad) {
      const key = fresh();
      const r = await send(a, { toPartyId: b.partyId, amount: ils('100'), recipientContext: ctx }, key);
      expect(r.status, label).toBe(422);
      expect(r.body, label).toMatchObject({ code: 'VALIDATION_FAILED', field });
      expect(JSON.stringify(r.body), label).not.toContain('secret');
      expect(await transfersWith(key), label).toBe(0);
    }
  });

  it('counts the statement in code points after NFC and trim: 280 emoji pass, an empty one is no statement', async () => {
    const key = fresh();
    const r = await send(a, { toPartyId: b.partyId, amount: ils('100'), recipientContext: { category: 'other', israelConnection: ` ${'🇮🇱'.repeat(140)} ` } }, key);
    expect(r.status).toBe(201);
    expect([...(r.body as { recipientContext: { israelConnection: string } }).recipientContext.israelConnection]).toHaveLength(280);
    const nfc = await send(a, { toPartyId: b.partyId, amount: ils('100'), recipientContext: { category: 'other', israelConnection: 'é'.repeat(280) } }, fresh());
    expect(nfc.status).toBe(201);
    const blank = fresh();
    const r2 = await send(a, { toPartyId: b.partyId, amount: ils('100'), recipientContext: { category: 'other', israelConnection: '   ' } }, blank);
    expect(r2.body).toEqual({ id: expect.any(String), state: 'settled', amount: ils('100'), recipientContext: { category: 'other' } });
    expect((await contextRows(blank)).rows[0]!.israel_connection).toBeNull();
  });
});

describe('when the context is required', () => {
  it('flag on and the amount at or over the threshold: required (422 on recipientContext, nothing created); under it, or in a currency with no threshold, optional', async () => {
    const atLimit = fresh();
    const refused = await send(a, { toPartyId: b.partyId, amount: ils(THRESHOLD_ILS.toString()) }, atLimit);
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({ code: 'VALIDATION_FAILED', field: 'recipientContext' });
    expect(await transfersWith(atLimit)).toBe(0);
    const over = await send(a, { toPartyId: b.partyId, amount: ils('30000') }, fresh());
    expect(over.body).toMatchObject({ code: 'VALIDATION_FAILED', field: 'recipientContext' });
    expect((await send(a, { toPartyId: b.partyId, amount: ils((THRESHOLD_ILS - 1n).toString()) }, fresh())).status).toBe(201);
    expect((await send(a, { toPartyId: b.partyId, amount: usd('90000') }, fresh())).status).toBe(201);
    const ok = fresh();
    expect((await send(a, { toPartyId: b.partyId, amount: ils(THRESHOLD_ILS.toString()), recipientContext: context() }, ok)).status).toBe(201);
    expect((await contextRows(ok)).rows).toHaveLength(1);
  });

  it('a replay of a send that already exists is not refused for a missing context (the transfer is made; the first request was judged)', async () => {
    const key = fresh();
    const body = { toPartyId: b.partyId, amount: ils('25000'), recipientContext: context() };
    const first = await send(a, body, key);
    const replay = await send(a, { toPartyId: b.partyId, amount: ils('25000') }, key);
    expect(replay.status).toBe(201);
    expect((replay.body as { id: string }).id).toBe((first.body as { id: string }).id);
  });

  it('a required-context send cannot settle without it after a failed store: a bare retry is 422 and settles nothing; a retry with the context settles with it', async () => {
    const key = fresh();
    const body = { toPartyId: b.partyId, amount: ils('30000') };
    const ctx = context('soldier', 'kept words');
    const before = await available(a.partyId);
    const spy = vi.spyOn(app.services.p2p, 'storeContext').mockRejectedValueOnce(new Error('connection lost'));
    expect((await send(a, { ...body, recipientContext: ctx }, key)).status).toBeGreaterThanOrEqual(500);
    spy.mockRestore();
    expect((await app.services.transfers.byKey(key))!.state).toBe('created');
    const bare = await send(a, body, key);
    expect(bare.status).toBe(422);
    expect(bare.body).toMatchObject({ code: 'VALIDATION_FAILED', field: 'recipientContext' });
    expect((await app.services.transfers.byKey(key))!.state).toBe('created');
    expect(await journalsOf(key)).toBe(0);
    expect(await available(a.partyId)).toBe(before);
    const ok = await send(a, { ...body, recipientContext: ctx }, key);
    expect(ok.body).toMatchObject({ state: 'settled', recipientContext: { category: 'soldier', israelConnection: 'kept words' } });
    expect(await journalsOf(key)).toBe(1);
    expect((await contextRows(key)).rows).toHaveLength(1);
  });

  it('a replay of a transfer already past created is answered as made, even when its context would be refused today (flag off, or a body now invalid)', async () => {
    const key = fresh();
    const made = await send(a, { toPartyId: b.partyId, amount: ils('1100'), recipientContext: context('rabbi', 'orig') }, key);
    const bad = await send(a, { toPartyId: b.partyId, amount: ils('1100'), recipientContext: { category: 'astronaut' } }, key);
    expect(bad.status).toBe(201);
    expect(bad.body).toEqual(made.body);
    contextFlag = false;
    try {
      expect((await send(a, { toPartyId: b.partyId, amount: ils('1100'), recipientContext: { category: 'astronaut' } }, key)).body).toMatchObject({ id: (made.body as { id: string }).id, state: 'settled' });
    } finally {
      contextFlag = true;
    }
  });

  it('a context that cannot be read back after the payment settled does not turn the send, or its replays, into an error', async () => {
    const key = fresh();
    const spy = vi.spyOn(app.services.p2p, 'contextOf').mockRejectedValue(new Error('cipher failure: secret-bytes'));
    try {
      const r = await send(a, { toPartyId: b.partyId, amount: ils('900'), recipientContext: context() }, key);
      expect(r.status).toBe(201);
      expect(r.body).toEqual({ id: expect.any(String), state: 'settled', amount: ils('900') });
      expect((await send(a, { toPartyId: b.partyId, amount: ils('900') }, key)).status).toBe(201);
    } finally {
      spy.mockRestore();
    }
    expect((await contextRows(key)).rows).toHaveLength(1);
  });

  it('with no threshold configured the context is always optional', async () => {
    delete thresholds.ILS;
    try {
      const r = await send(a, { toPartyId: b.partyId, amount: ils('90000') }, fresh());
      expect(r.status).toBe(201);
      expect(r.body).toEqual({ id: expect.any(String), state: 'settled', amount: ils('90000') });
    } finally {
      thresholds.ILS = THRESHOLD_ILS;
    }
  });

  it('with the flag off a supplied context is ignored: not validated, not stored, not echoed, and never required', async () => {
    contextFlag = false;
    try {
      const key = fresh();
      const r = await send(a, { toPartyId: b.partyId, amount: ils('5000'), recipientContext: { category: 'astronaut', israelConnection: 'secret-ignored\u0007' } }, key);
      expect(r.status).toBe(201);
      expect(r.body).toEqual({ id: expect.any(String), state: 'settled', amount: ils('5000') });
      expect((await contextRows(key)).rows).toHaveLength(0);
      const big = await send(a, { toPartyId: b.partyId, amount: ils('90000') }, fresh());
      expect(big.status).toBe(201);
    } finally {
      contextFlag = true;
    }
  });
});

describe('T-1183: the send wizard off leaves T-1105 as it is', () => {
  it('with the context on and phase1.sendWizard off, a send carrying all five (invalid values for the three new keys) is 201 with only category and israelConnection stored and echoed', async () => {
    const key = fresh();
    const r = await send(a, { toPartyId: b.partyId, amount: ils('5000'), recipientContext: { ...context('soldier', 'wizard off words'), recipientName: 'Ignored Name', qualificationBasis: 'not-a-basis', organizationId: 'not-an-org' } }, key);
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ id: expect.any(String), state: 'settled', amount: ils('5000'), recipientContext: { category: 'soldier', israelConnection: 'wizard off words' } });
    expect((await contextRows(key)).rows).toHaveLength(1);
    expect(await count(`select count(*)::int as n from ops.transfer_send_wizard`)).toBe(0);
  });
});

describe('who can see it', () => {
  it('only the sender, in the send answer: the cancel answer, the recipient, the notification and another member replaying the key see nothing', async () => {
    // A first ₪600 to a new counterparty waits two hours (T-0506), so there is a held transfer to cancel.
    const c = await register('+972501105003');
    const key = fresh();
    const before = (host.simulators.notify as NotifySimulator).sent.length;
    const r = await send(a, { toPartyId: c.partyId, amount: ils('60000'), recipientContext: context('seminary_student', 'studying in Jerusalem') }, key);
    expect(r.body).toMatchObject({ state: 'pending_hold', recipientContext: { category: 'seminary_student', israelConnection: 'studying in Jerusalem' } });
    const id = (r.body as { id: string }).id;
    const cancel = await dispatch(app, { method: 'POST', url: `/v1/transfers/${id}/cancel`, headers: { authorization: `Bearer ${a.access}`, 'idempotency-key': fresh(), 'x-step-up': a.stepUp }, rawBody: '', now: NOW });
    expect(cancel.status).toBe(200);
    expect(JSON.stringify(cancel.body)).not.toContain('recipientContext');
    expect(JSON.stringify(cancel.body)).not.toContain('Jerusalem');
    // Another member naming the key is refused as another operation's, and told nothing of it.
    const other = await send(c, { toPartyId: a.partyId, amount: ils('60000'), recipientContext: context() }, key);
    expect(other.status).toBe(409);
    expect(JSON.stringify(other.body)).not.toContain('Jerusalem');
    expect(JSON.stringify((host.simulators.notify as NotifySimulator).sent.slice(before))).not.toContain('Jerusalem');
    // The recipient's own profile is never read: the send works with no profile on either side and answers only what the sender wrote.
    expect(await count(`select count(*)::int as n from identity.recipient_profile`)).toBe(0);
  });
});

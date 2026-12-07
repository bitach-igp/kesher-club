// TST-CRD-004 per-diem card routes (T-1222, REQ-CRD-004, REQ-CRD-005): list my per-diems, read my card, freeze and unfreeze (a fresh step-up to
// unfreeze), behind `wallet.perDiem`, over dispatch(app), PGlite and the MemberCardSimulator.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { MemberCardSimulator, SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { linkRef } from '../ops/external-ref.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PERDIEM_ACCOUNT_REF } from '../wallet/member-accounts.ts';
import { PERDIEM_CARD_REF } from './per-diem-card.ts';

const NOW = new Date('2026-12-07T09:00:00Z');
const PROVIDER = 'sim';
const KEY = 'freeze-key-0001';

let db: TestDatabase;
let on: App;
let off: App;
const sim = new MemberCardSimulator();
/** Shared by both apps, so a session signed in on one is known to the other. */
const identity = new InMemoryIdentityRepository();
interface Person {
  partyId: string;
  access: string;
  stepUp: string;
}
let noa: Person;
let avi: Person;
let institutionId: string;

async function build(perDiem: boolean, signingKey: Awaited<ReturnType<typeof generateSigningKey>>): Promise<App> {
  const host = new SimulatorHost();
  for (const capability of ['member-account', 'member-card'] as const) {
    host.registry.register(capability, PROVIDER, () => (capability === 'member-card' ? sim : {}));
    host.registry.bind({ capability, market: 'IL', provider: PROVIDER, mode: 'sandbox' });
  }
  return createApp({ db, registry: host.registry, market: 'IL', identity, signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.perDiem': perDiem }) });
}

/** A member with a passkey session and a fresh step-up. */
async function person(app: App, phone: string): Promise<Person> {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Phone' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `web-${phone}`, deviceName: 'Phone', response: await device.register(r1.options!) });
  const access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  return { partyId: principal.partyId, access, stepUp: (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken };
}

/** An enrolment of `partyId` with a per-diem account and, unless `card` is false, an issued card. */
async function enrol(partyId: string, o: { card?: boolean; account?: boolean; cardStatus?: 'active' | 'frozen'; institution?: string } = {}): Promise<{ enrolment: string; ref: string | undefined }> {
  const enrolment = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, o.institution ?? institutionId, partyId]);
  if (o.account !== false) await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: PROVIDER, externalId: `a:${enrolment.slice(-12)}` });
  let ref: string | undefined;
  if (o.card !== false) {
    ref = sim.addCard('chapA', o.cardStatus ?? 'active');
    await linkRef(db, { entityType: PERDIEM_CARD_REF, entityId: enrolment, provider: PROVIDER, externalId: ref });
  }
  return { enrolment, ref };
}

const call = (app: App, who: { access: string; stepUp?: string } | undefined, method: string, url: string, o: { body?: unknown; key?: string | null; stepUp?: boolean } = {}) =>
  dispatch(app, {
    method,
    url,
    headers: { ...(who ? { authorization: `Bearer ${who.access}` } : {}), ...(o.key === null ? {} : o.key ? { 'idempotency-key': o.key } : method === 'POST' ? { 'idempotency-key': KEY } : {}), ...(o.stepUp && who?.stepUp ? { 'x-step-up': who.stepUp } : {}) },
    rawBody: o.body === undefined ? '' : JSON.stringify(o.body),
    now: NOW,
  });
const setStatus = (app: App, who: Person | undefined, enrolment: string, status: unknown, o: { key?: string | null; stepUp?: boolean } = {}) => call(app, who, 'POST', `/v1/per-diem/${enrolment}/card/status`, { body: { status }, ...o });

beforeAll(async () => {
  db = await createTestDatabase();
  const signingKey = await generateSigningKey();
  on = await build(true, signingKey);
  off = await build(false, signingKey);
  noa = await person(on, '+972501222001');
  avi = await person(on, '+972501222002');
  institutionId = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
}, 60_000);
afterAll(() => db.close());

describe('per-diem card routes (T-1222, TST-CRD-004)', () => {
  it('answers 404 FEATURE_OFF on all three with wallet.perDiem off, even without a step-up; no bearer is 401', async () => {
    const w = await enrol(noa.partyId);
    expect((await call(off, noa, 'GET', '/v1/per-diem')).body).toMatchObject({ code: 'FEATURE_OFF' });
    expect((await call(off, noa, 'GET', '/v1/per-diem')).status).toBe(404);
    expect((await call(off, noa, 'GET', `/v1/per-diem/${w.enrolment}/card`)).status).toBe(404);
    for (const status of ['frozen', 'active']) {
      const r = await setStatus(off, noa, w.enrolment, status);
      expect([r.status, (r.body as { code: string }).code]).toEqual([404, 'FEATURE_OFF']);
    }
    expect((await call(on, undefined, 'GET', '/v1/per-diem')).status).toBe(401);
    expect((await call(on, undefined, 'GET', `/v1/per-diem/${w.enrolment}/card`)).status).toBe(401);
    expect((await setStatus(on, undefined, w.enrolment, 'frozen')).status).toBe(401);
    expect(sim.applied(w.ref!)).toBe(0);
  });

  it('lists only the caller\'s own enrolments that hold an account, with hasCard, and no vendor id', async () => {
    const mine = await enrol(noa.partyId, { card: true });
    const noCard = await enrol(noa.partyId, { card: false });
    const noAccount = await enrol(noa.partyId, { account: false });
    const theirs = await enrol(avi.partyId);
    const body = (await call(on, noa, 'GET', '/v1/per-diem')).body as { items: { enrolmentId: string; institutionId: string; institutionName: string; hasCard: boolean }[] };
    const byId = new Map(body.items.map((i) => [i.enrolmentId, i]));
    expect(byId.get(mine.enrolment)).toEqual({ enrolmentId: mine.enrolment, institutionId, institutionName: 'Yeshivat Example', hasCard: true });
    expect(byId.get(noCard.enrolment)).toMatchObject({ hasCard: false });
    expect(byId.has(noAccount.enrolment)).toBe(false);
    expect(byId.has(theirs.enrolment)).toBe(false);
    const text = JSON.stringify(body);
    expect(text).not.toContain(mine.ref!);
    expect(text).not.toContain('a:');
    const aviList = (await call(on, avi, 'GET', '/v1/per-diem')).body as { items: { enrolmentId: string }[] };
    expect(aviList.items.map((i) => i.enrolmentId)).toEqual([theirs.enrolment]);
  });

  it('reads the card status', async () => {
    const w = await enrol(noa.partyId, { cardStatus: 'frozen' });
    const r = await call(on, noa, 'GET', `/v1/per-diem/${w.enrolment}/card`);
    expect([r.status, r.body]).toEqual([200, { status: 'frozen' }]);
  });

  it('freezes without a step-up; unfreezing without one is 401 and the card stays frozen; with a fresh one it is active', async () => {
    const w = await enrol(noa.partyId);
    const frozen = await setStatus(on, noa, w.enrolment, 'frozen');
    expect([frozen.status, frozen.body]).toEqual([200, { status: 'frozen' }]);
    const denied = await setStatus(on, noa, w.enrolment, 'active', { key: 'unfreeze-key-01' });
    expect([denied.status, (denied.body as { code: string }).code]).toEqual([401, 'STEP_UP_REQUIRED']);
    expect((await call(on, noa, 'GET', `/v1/per-diem/${w.enrolment}/card`)).body).toEqual({ status: 'frozen' });
    const active = await setStatus(on, noa, w.enrolment, 'active', { key: 'unfreeze-key-01', stepUp: true });
    expect([active.status, active.body]).toEqual([200, { status: 'active' }]);
    expect((await sim.cardStatus(w.ref!)).status).toBe('active');
  });

  it('answers 422 for a missing or 7-character Idempotency-Key and for a status the member cannot set', async () => {
    const w = await enrol(noa.partyId);
    for (const key of [null, 'short-7']) expect((await setStatus(on, noa, w.enrolment, 'frozen', { key })).status).toBe(422);
    for (const status of ['closed', 'lost', 'stolen', 'bogus', undefined]) expect((await setStatus(on, noa, w.enrolment, status, { stepUp: true })).status).toBe(422);
    expect((await call(on, noa, 'POST', `/v1/per-diem/${w.enrolment}/card/status`, { body: ['frozen'] })).status).toBe(422);
    expect(sim.applied(w.ref!)).toBe(0);
  });

  it('answers the same 404 NOT_FOUND for another member\'s enrolment, an unknown id and an enrolment with no card', async () => {
    const theirs = await enrol(avi.partyId);
    const none = await enrol(noa.partyId, { card: false });
    const seen = new Set<string>();
    for (const id of [theirs.enrolment, uuidv7(NOW), none.enrolment]) {
      const reads = [await call(on, noa, 'GET', `/v1/per-diem/${id}/card`), await setStatus(on, noa, id, 'frozen'), await setStatus(on, noa, id, 'active', { stepUp: true })];
      for (const r of reads) {
        expect([r.status, (r.body as { code: string }).code]).toEqual([404, 'NOT_FOUND']);
        seen.add(JSON.stringify((r.body as { detail?: string }).detail));
      }
    }
    expect(seen.size).toBe(1);
    expect(sim.applied(theirs.ref!)).toBe(0);
  });

  it('a replay of the same key and body answers the same status with one vendor action', async () => {
    const w = await enrol(noa.partyId);
    const first = await setStatus(on, noa, w.enrolment, 'frozen', { key: 'replay-key-0001' });
    const second = await setStatus(on, noa, w.enrolment, 'frozen', { key: 'replay-key-0001' });
    expect([first.status, first.body]).toEqual([200, { status: 'frozen' }]);
    expect([second.status, second.body]).toEqual([200, { status: 'frozen' }]);
    expect(sim.applied(w.ref!)).toBe(1);
  });

  it('answers 503 PROVIDER_UNAVAILABLE when the vendor is down, with no vendor words', async () => {
    const w = await enrol(noa.partyId);
    sim.outage(w.ref!);
    const r = await setStatus(on, noa, w.enrolment, 'frozen');
    expect([r.status, (r.body as { code: string }).code]).toEqual([503, 'PROVIDER_UNAVAILABLE']);
    expect(JSON.stringify(r.body)).not.toContain(w.ref!);
  });
});

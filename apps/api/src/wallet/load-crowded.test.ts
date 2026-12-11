// TST-WAL-002, TST-WAL-003 (T-1453, REQ-WAL-002, REQ-WAL-003, B5): PROVIDER_FUNDING=crowded through the whole app. `createApp` over the registry
// `overridesFromConfig` builds (Crowded funding and member account over ONE FakeCrowded behind an injected fetch), PGlite and `dispatch`. Two members
// at two institutions, each with a per-diem opened in its own home chapter, load by the hosted page: each load makes its collection and intent in
// its OWN institution's chapter, with its own owner's contact. No network.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CrowdedClient, CrowdedPerDiemAccounts, FakeCrowded, InMemoryKeyLedger } from '@zuz/adapters';
import { Secret, uuidv7 } from '@zuz/domain';
import { fixedClock, SIM_OTP_CODE, SimPasskeyDevice, type AdvanceableClock, type InstitutionBankingSimulator, type ProviderRegistry } from '@zuz/ports';
import { createApp, type App } from '../app.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { createRegistry, overridesFromConfig } from '../registry.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { decideKyb } from '../test-institution.ts';
import { MemberAccountService } from './member-accounts.ts';
import { settleKey, type LoadView } from './loads.ts';

const T = new Date('2026-12-11T09:00:00Z');
const TOKEN = 'crowded-token-do-not-print';
const USD_100 = { minor: '10000', currency: 'USD' };
const XFF = '198.51.100.20, 203.0.113.7';
const OWNER = { firstName: 'Dovid', lastName: 'Levi' };
let db: TestDatabase;
let fake: FakeCrowded;
let app: App;
let registry: ProviderRegistry;
// Opens the per-diems. `MemberAccountService.open` calls the vendor inside a transaction, and PGlite has one connection, so an adapter whose key ledger is the same
// database would wait on its own transaction (a pool does not). The app's binding is the one under test; this opener is a second adapter on the same fake with an in-memory ledger.
let perDiem: CrowdedPerDiemAccounts;
let bank: InstitutionBankingSimulator;
let chapters: { A: string; B: string };
let seq = 0;

interface Member {
  partyId: string;
  access: string;
  stepUp: string;
  enrolment: string;
  inst: string;
}

beforeAll(async () => {
  db = await createTestDatabase();
  fake = new FakeCrowded({ token: TOKEN, now: () => T });
  fake.autoSettlePendingBook = true;
  chapters = { A: fake.seedChapter('Home A'), B: fake.seedChapter('Home B') };
  const config = {
    APP_ENV: 'development',
    PROVIDER_INSTITUTION_BANKING: 'sim' as const,
    PROVIDER_FUNDING: 'crowded' as const,
    PROVIDER_MEMBER_ACCOUNT: 'crowded' as const,
    CROWDED_BASE_URL: 'https://sandbox.fake.invalid/api/v1',
    CROWDED_API_TOKEN: new Secret(TOKEN),
    CROWDED_MEMBER_HMAC_KEY: new Secret('member-hmac-key-do-not-print-0123456789'),
    CROWDED_FUNDING_HMAC_KEY: new Secret('funding-hmac-key-do-not-print-0123456789'),
    CROWDED_ACH_HOLD_DAYS: 3,
    CROWDED_REDIRECT_HOSTS: ['app.example'],
  };
  const clock = fixedClock(T.toISOString()) as AdvanceableClock;
  const built = createRegistry('sim', clock, overridesFromConfig(config, db, undefined, fake.fetch));
  registry = built.registry;
  perDiem = new CrowdedPerDiemAccounts({ client: new CrowdedClient({ baseUrl: config.CROWDED_BASE_URL, token: TOKEN, fetch: fake.fetch }), hmacKey: config.CROWDED_MEMBER_HMAC_KEY.reveal(), ledger: new InMemoryKeyLedger(), now: () => T });
  bank = built.simulators.simulators['institution-banking'] as InstitutionBankingSimulator;
  // The app reads an institution's home from its own US banking link, kept under the per-diem provider's name (per-diem-home.ts). Banking stays the simulator here
  // (the Crowded banking adapter is another card's); it is registered as `crowded` so `admit` finds a home. The home each per-diem is OPENED in is chosen below.
  registry.register('institution-banking', 'crowded', () => bank);
  registry.bind({ capability: 'institution-banking', market: 'US', provider: 'crowded', mode: 'sim' });
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  const flags = new StaticFlags(undefined, { 'wallet.enabled': true, 'funding.ach': true, 'institutions.usBanking': true, 'institutions.deposits': true });
  app = createApp({ db, registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => T, flags, pii, identity: new PostgresIdentityRepository(db, pii) });
}, 60_000);
afterAll(async () => db.close());

/** An institution with its own approved US entity and KYB open, so the app's `perDiemHome` resolves (as load-wiring.test.ts sets it up). */
async function institution(): Promise<string> {
  const id = uuidv7(T);
  const n = seq++;
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'US')`, [id]);
  await decideKyb(db, id);
  await app.services.usBanking.link(id, uuidv7(T), { holder: 'institution', usEntity: { legalName: `ent_ok Friends ${n}`, ein: '12-3456789' } }, `own-link-${n}-0001`, '198.51.100.4', T);
  const ref = (await app.services.usBanking.account(id))!.ref!;
  await app.services.usBanking.onProviderApplication(ref, bank.decide(ref), T);
  return id;
}

/** A signed-in member enrolled at a new institution, with a per-diem opened the real way (MemberAccountService.open) in `home`. */
async function member(home: string): Promise<Member> {
  const s = app.services;
  const n = seq++;
  const started = await s.otp.start({ phone: `+1212555${String(7000 + n)}`, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `dev-c-${n}`, deviceName: 'Dana' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `dev-c-${n}`, deviceName: 'Dana', response: await device.register(r1.options!) });
  const access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  const stepUp = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
  const inst = await institution();
  const enrolment = uuidv7(T);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, inst, principal.partyId]);
  const opener = new MemberAccountService({
    db,
    flags: new StaticFlags(undefined, { 'wallet.perDiem': true }),
    port: perDiem,
    provider: 'crowded',
    homeOf: async () => `h:${home}`,
    owners: { read: async () => ({ owner: { ...OWNER, email: `c${n}@example.test`, mobile: `+1415555${String(2000 + n)}` } }) },
    eligible: async () => true,
  });
  expect((await opener.open({ enrolmentId: enrolment }, T)).created).toBe(true);
  return { partyId: principal.partyId, access, stepUp, enrolment, inst };
}

const post = (m: Member, body: Record<string, unknown>, key: string) =>
  dispatch(app, {
    method: 'POST',
    url: '/v1/loads',
    headers: { authorization: `Bearer ${m.access}`, 'idempotency-key': key, 'x-step-up': m.stepUp, 'x-forwarded-for': XFF },
    rawBody: JSON.stringify({ memberPartyId: m.partyId, amount: USD_100, method: 'hosted', consent: true, ...body }),
    now: T,
  });
const count = async (sql: string, args: unknown[]) => Number((await db.query<{ n: string }>(sql, args)).rows[0]!.n);
const linkOf = async (transferId: string) => (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'transfer' and entity_id = $1 and provider = 'crowded'`, [transferId])).rows[0]?.external_id;
const intentCalls = (chapter: string) => fake.calls.filter((c) => c.method === 'POST' && c.path.includes(`/chapters/${chapter}/`) && /\/intents$/.test(c.path));
const collectionCalls = (chapter: string) => fake.calls.filter((c) => c.method === 'POST' && c.path.includes(`/chapters/${chapter}/`) && /\/collections$/.test(c.path));

describe('B5 Crowded through the app, a chapter per load (T-1453)', () => {
  it('each hosted load pays into its own institution\'s chapter with its own owner, replays to the same page, and settles once when paid', async () => {
    const a = await member(chapters.A);
    const b = await member(chapters.B);
    const seen: Record<string, { view: LoadView; intent: string }> = {};
    for (const [name, m, chapter] of [['a', a, chapters.A], ['b', b, chapters.B]] as const) {
      const res = await post(m, {}, `b5-hosted-${name}-0001`);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const view = res.body as LoadView;
      expect(view).toMatchObject({ state: 'requires_action', amount: USD_100, action: { type: 'payment_page', url: expect.stringMatching(/^https:\/\//) } });
      const link = (await linkOf(view.id))!;
      expect(link).toMatch(new RegExp(`^crowded:${chapter}:`));
      const intent = link.split(':')[2]!;
      // The collection and the intent were made in THIS chapter only, and the intent is the one the page answers.
      expect(collectionCalls(chapter)).toHaveLength(1);
      expect(intentCalls(chapter)).toHaveLength(1);
      expect(view.action!.url).toBe(`${fake.paymentUrlBase}/${intent}`);
      const request = fake.intentRequest(intent);
      expect(request.payerIp).toBe('203.0.113.7');
      expect((intentCalls(chapter)[0]!.body as { data?: { userConsented?: boolean } }).data?.userConsented ?? (intentCalls(chapter)[0]!.body as { userConsented?: boolean }).userConsented).toBe(true);
      expect(request.contactId).toBeDefined();
      seen[name] = { view, intent };
    }
    // Two owners, two contacts, and neither chapter saw the other's calls.
    expect(fake.intentRequest(seen['a']!.intent).contactId).not.toBe(fake.intentRequest(seen['b']!.intent).contactId);
    expect(seen['a']!.view.action!.url).not.toBe(seen['b']!.view.action!.url);

    // A replay under the same key: the same page, no second intent anywhere.
    const again = await post(a, {}, 'b5-hosted-a-0001');
    expect((again.body as LoadView).action!.url).toBe(seen['a']!.view.action!.url);
    expect(intentCalls(chapters.A)).toHaveLength(1);
    expect(intentCalls(chapters.B)).toHaveLength(1);
    expect(await count(`select count(*) as n from ledger.journal where idempotency_key = $1`, [settleKey('b5-hosted-a-0001')])).toBe(0);

    // The fake pays A's intent by card; the next replay settles, once, for $100.
    fake.payIntent(`${chapters.A}:-:${seen['a']!.intent}`, 'card');
    const settled = await post(a, {}, 'b5-hosted-a-0001');
    expect(settled.body).toMatchObject({ state: 'settled' });
    expect(await count(`select count(*) as n from ledger.journal where idempotency_key = $1`, [settleKey('b5-hosted-a-0001')])).toBe(1);
    expect((await app.services.accounts.purses(a.partyId)).find((p) => p.currency === 'USD')!.available.minor).toBe(10_000n);
    await post(a, {}, 'b5-hosted-a-0001');
    expect(await count(`select count(*) as n from ledger.journal where idempotency_key = $1`, [settleKey('b5-hosted-a-0001')])).toBe(1);
    // B was never paid.
    expect((await post(b, {}, 'b5-hosted-b-0001')).body).toMatchObject({ state: 'requires_action' });
  }, 60_000);

  it('a card load is 422 "This funding method is not supported" on the real binding, with no transfer', async () => {
    const m = await member(chapters.A);
    const before = fake.calls.length;
    const res = await post(m, { method: 'card', paymentMethodId: 'pm_ok' }, 'b5-card-0001');
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', detail: 'This funding method is not supported' });
    expect(await count(`select count(*) as n from ops.transfer where from_party_id = $1`, [m.partyId])).toBe(0);
    expect(fake.calls.length).toBe(before);
  }, 60_000);
});

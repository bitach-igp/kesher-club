// TST-AUTH-001 (passkey half) and TST-AUTH-002: enrol a passkey right after OTP; passkeys are the
// default sign-in with device binding; OTP is offered only for recovery.
import { createHash, randomBytes } from 'node:crypto';
import { Secret } from '@zuz/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthSimulator, SIM_OTP_CODE, SimPasskeyDevice, fixedClock, type AdvanceableClock, type PasskeyAuthenticationOptions, type PasskeyAuthenticationResponse, type PasskeyRegistrationOptions, type PasskeyRegistrationResponse } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PostgresIdentityRepository } from './pg-repository.ts';
import { InMemoryIdentityRepository } from './repository.ts';
import { MemoryAuthEvents } from './auth-events.ts';
import { OtpService } from './otp.ts';
import { PasskeyService } from './passkeys.ts';
import { TokenService, generateSigningKey } from './tokens.ts';

async function setup() {
  const clock = fixedClock() as AdvanceableClock;
  const repo = new InMemoryIdentityRepository();
  const port = new AuthSimulator(clock);
  const otp = new OtpService(port, repo, clock);
  const tokens = new TokenService(repo, await generateSigningKey(), { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
  const events = new MemoryAuthEvents();
  const passkeys = new PasskeyService(port, repo, tokens, clock, otp, undefined, events);
  return { clock, repo, port, otp, tokens, passkeys, events };
}

async function registerUser(s: Awaited<ReturnType<typeof setup>>, phone = '+972501234567') {
  const { otpId } = await s.otp.start({ phone, locale: 'en' });
  const v = await s.otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const step1 = await s.passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa’s iPhone' });
  const response = await device.register(step1.options!);
  const step2 = await s.passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa’s iPhone', response });
  return { device, tokens: step2.tokens!, credentialId: step2.credentialId! };
}

describe('PasskeyService registration (REQ-AUTH-001)', () => {
  it('OTP → options → verified response creates an active account with a stored passkey and signs in', async () => {
    const s = await setup();
    const { tokens, credentialId } = await registerUser(s);
    const principal = await s.tokens.verifyAccess(tokens.accessToken);
    const user = await s.repo.findUserByPhone('+972501234567');
    expect(user?.status).toBe('active');
    expect(principal.partyId).toBe(user!.partyId);
    const creds = await s.repo.listPasskeys(user!.partyId);
    expect(creds.map((c) => c.credentialId)).toEqual([credentialId]);
    expect(creds[0]!.deviceName).toBe('Noa’s iPhone');
  });

  it('registering the same phone twice is refused as a conflict', async () => {
    const s = await setup();
    await registerUser(s);
    await expect(registerUser(s)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('a signed-in user can add a passkey for a second device', async () => {
    const s = await setup();
    const { tokens } = await registerUser(s);
    const principal = await s.tokens.verifyAccess(tokens.accessToken);
    const device2 = new SimPasskeyDevice();
    const step1 = await s.passkeys.register({ principal, deviceId: 'pixel-1', deviceName: 'Pixel' });
    const step2 = await s.passkeys.register({ principal, deviceId: 'pixel-1', deviceName: 'Pixel', response: await device2.register(step1.options!) });
    expect(step2.credentialId).toBeTruthy();
    expect((await s.repo.listPasskeys(principal.partyId)).length).toBe(2);
  });

  it('a registration response for another challenge is rejected', async () => {
    const s = await setup();
    const { otpId } = await s.otp.start({ phone: '+972501234567', locale: 'en' });
    const v = await s.otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' });
    const step1 = await s.passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'd', deviceName: 'd' });
    const forged = await new SimPasskeyDevice().register({ ...step1.options!, challenge: 'bm90LXRoZS1jaGFsbGVuZ2U' });
    await expect(s.passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'd', deviceName: 'd', response: forged })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });
});

describe('PasskeyService authentication (REQ-AUTH-002)', () => {
  it('sign-in offers passkey options only (no OTP) and issues device-bound tokens on a valid assertion', async () => {
    const s = await setup();
    const { device } = await registerUser(s);
    const step1 = await s.passkeys.authenticate({ deviceId: 'iphone-1' });
    expect(step1.options?.userVerification).toBe('required');
    expect(step1).not.toHaveProperty('otp');
    expect(step1.recovery).toEqual({ label: "Can't use passkey?", path: '/auth/otp' });
    const step2 = await s.passkeys.authenticate({ deviceId: 'iphone-1', response: await device.authenticate(step1.options!) });
    const principal = await s.tokens.verifyAccess(step2.tokens!.accessToken);
    expect(principal.deviceId).toBe('iphone-1');
    expect(principal.restrictedUntil).toBeUndefined();
  });

  it('a replayed assertion (same counter) and a stranger\'s key are both refused', async () => {
    const s = await setup();
    const { device } = await registerUser(s);
    const step1 = await s.passkeys.authenticate({ deviceId: 'iphone-1' });
    const assertion = await device.authenticate(step1.options!);
    await s.passkeys.authenticate({ deviceId: 'iphone-1', response: assertion });
    await expect(s.passkeys.authenticate({ deviceId: 'iphone-1', response: assertion })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    const stranger = new SimPasskeyDevice();
    await stranger.register(await s.port.registrationOptions({ id: 'x', name: 'x' }));
    const again = await s.passkeys.authenticate({ deviceId: 'iphone-1' });
    const forged = { ...(await stranger.authenticate(again.options!)), credentialId: assertion.credentialId };
    await expect(s.passkeys.authenticate({ deviceId: 'iphone-1', response: forged })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('the signature counter advances in storage after each sign-in', async () => {
    const s = await setup();
    const { device } = await registerUser(s);
    for (let i = 1; i <= 2; i++) {
      const o = await s.passkeys.authenticate({ deviceId: 'iphone-1' });
      await s.passkeys.authenticate({ deviceId: 'iphone-1', response: await device.authenticate(o.options!) });
    }
    const [cred] = await s.repo.listPasskeys((await s.repo.findUserByPhone('+972501234567'))!.partyId);
    expect(cred!.counter).toBe(2);
  });

  it('a new device sign-in records the device and notifies the other devices', async () => {
    const s = await setup();
    const { device } = await registerUser(s);
    const o = await s.passkeys.authenticate({ deviceId: 'ipad-9' });
    await s.passkeys.authenticate({ deviceId: 'ipad-9', response: await device.authenticate(o.options!) });
    const user = (await s.repo.findUserByPhone('+972501234567'))!;
    const devices = await s.repo.listDevices(user.partyId);
    expect(devices.map((d) => d.deviceId).sort()).toEqual(['ipad-9', 'iphone-1']);
    expect(s.events.items.filter((e) => e.type === 'new_device_sign_in').length).toBe(1);
  });
});

// T-0682: the ceremonies are rows, so a registration or sign-in started on one API task finishes on another.
describe('PasskeyService ceremonies across two instances (T-0682)', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await createTestDatabase();
  });
  afterAll(async () => {
    await db.close();
  });

  async function twoInstances() {
    const clock = fixedClock() as AdvanceableClock;
    const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
    const key = await generateSigningKey();
    // One simulator: it stands in for the WebAuthn library, whose challenge check is not our process state.
    const port = new AuthSimulator(clock);
    const make = () => {
      const repo = new PostgresIdentityRepository(db, pii);
      const otp = new OtpService(port, repo, clock);
      const tokens = new TokenService(repo, key, { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
      return { repo, otp, tokens, passkeys: new PasskeyService(port, repo, tokens, clock, otp) };
    };
    return { clock, a: make(), b: make() };
  }

  async function verifiedOtp(i: { otp: OtpService }, phone: string) {
    const { otpId } = await i.otp.start({ phone, locale: 'en' });
    return (await i.otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' })).otpSessionToken!;
  }

  it('a registration started on A completes on B and signs in; a second completion fails', async () => {
    const t = await twoInstances();
    const token = await verifiedOtp(t.a, '+972501110001');
    const device = new SimPasskeyDevice();
    const step1 = await t.a.passkeys.register({ otpSessionToken: token, deviceId: 'iphone-1', deviceName: 'x' });
    const response = await device.register(step1.options!);
    const step2 = await t.b.passkeys.register({ otpSessionToken: token, deviceId: 'iphone-1', deviceName: 'x', response });
    expect(step2.tokens?.accessToken).toBeTruthy();
    await expect(t.a.passkeys.register({ otpSessionToken: token, deviceId: 'iphone-1', deviceName: 'x', response })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('a sign-in started on A completes on B; a second completion fails; a stale one is refused', async () => {
    const t = await twoInstances();
    const token = await verifiedOtp(t.a, '+972501110002');
    const device = new SimPasskeyDevice();
    const r1 = await t.a.passkeys.register({ otpSessionToken: token, deviceId: 'iphone-1', deviceName: 'x' });
    await t.a.passkeys.register({ otpSessionToken: token, deviceId: 'iphone-1', deviceName: 'x', response: await device.register(r1.options!) });

    const a1 = await t.a.passkeys.authenticate({ deviceId: 'iphone-1' });
    const assertion = await device.authenticate(a1.options!);
    const a2 = await t.b.passkeys.authenticate({ deviceId: 'iphone-1', response: assertion });
    expect(a2.tokens?.accessToken).toBeTruthy();
    await expect(t.a.passkeys.authenticate({ deviceId: 'iphone-1', response: assertion })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });

    const a3 = await t.a.passkeys.authenticate({ deviceId: 'iphone-1' });
    const stale = await device.authenticate(a3.options!);
    t.clock.advance(60_001);
    await expect(t.b.passkeys.authenticate({ deviceId: 'iphone-1', response: stale })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('keeps the otp-session token out of the ceremony table', async () => {
    const t = await twoInstances();
    const token = await verifiedOtp(t.a, '+972501110003');
    await t.a.passkeys.register({ otpSessionToken: token, deviceId: 'iphone-1', deviceName: 'x' });
    const rows = await db.query(`select * from identity.passkey_ceremony`);
    expect(JSON.stringify(rows.rows)).not.toContain(token);
  });
});

describe('PasskeyService registration ceremony key (REQ-AUTH-001)', () => {
  // The key is what the second step looks the ceremony up by, and what the table stores: sha256 of `deviceId|subject`, base64url.
  // The expected values come from node:crypto here, not from the code under test.
  const keyOf = (text: string) => createHash('sha256').update(text, 'utf8').digest('base64url');
  const capture = (s: Awaited<ReturnType<typeof setup>>) => {
    const keys: string[] = [];
    const save = s.repo.saveCeremony.bind(s.repo);
    s.repo.saveCeremony = (c, staleBefore) => (keys.push(c.key), save(c, staleBefore));
    return keys;
  };

  it('is sha256 of deviceId|otpSessionToken for a new member', async () => {
    const s = await setup();
    const keys = capture(s);
    const { otpId } = await s.otp.start({ phone: '+972501234567', locale: 'en' });
    const v = await s.otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' });
    await s.passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'x' });
    expect(keys).toEqual([keyOf(`iphone-1|${v.otpSessionToken!}`)]);
    expect(keys[0]).not.toBe(keyOf('iphone-1|'));
  });

  it('is sha256 of deviceId|partyId for a signed-in member, and of deviceId|recoveryFor for a recovery', async () => {
    const s = await setup();
    const { tokens } = await registerUser(s);
    const principal = await s.tokens.verifyAccess(tokens.accessToken);
    const keys = capture(s);
    await s.passkeys.register({ principal, deviceId: 'pixel-1', deviceName: 'x' });
    await s.passkeys.register({ recoveryFor: 'party-recover-1', deviceId: 'pixel-2', deviceName: 'x' });
    expect(keys).toEqual([keyOf(`pixel-1|${principal.partyId}`), keyOf('pixel-2|party-recover-1')]);
  });

  it('prefers the otp session token, then the principal, then recoveryFor, when more than one is given', async () => {
    const s = await setup();
    const { tokens } = await registerUser(s);
    const principal = await s.tokens.verifyAccess(tokens.accessToken);
    const keys = capture(s);
    await s.passkeys.register({ otpSessionToken: 'tok-1', principal, recoveryFor: 'party-x', deviceId: 'd', deviceName: 'x' }).catch(() => undefined);
    await s.passkeys.register({ principal, recoveryFor: 'party-x', deviceId: 'd', deviceName: 'x' });
    expect(keys).toEqual([keyOf('d|tok-1'), keyOf(`d|${principal.partyId}`)]);
  });

  it('separates devices and subjects (the | cannot be forged across them)', async () => {
    const s = await setup();
    const keys = capture(s);
    await s.passkeys.register({ recoveryFor: 'b', deviceId: 'a', deviceName: 'x' });
    await s.passkeys.register({ recoveryFor: 'a|b', deviceId: 'x', deviceName: 'x' });
    expect(keys).toEqual([keyOf('a|b'), keyOf('x|a|b')]);
    expect(keys[0]).not.toBe(keys[1]);
  });
});

// T-1210: the response is a union of the simulator form and WebAuthn JSON, and the body is untrusted.
const webAuthnAssertion = (id: string): PasskeyAuthenticationResponse => ({ id, rawId: id, type: 'public-key', response: { clientDataJSON: 'e30', authenticatorData: 'AAAA', signature: 'MEUC' }, clientExtensionResults: {} });
const webAuthnRegistration = (id: string): PasskeyRegistrationResponse => ({ id, rawId: id, type: 'public-key', response: { clientDataJSON: 'e30', attestationObject: 'o2NmbXRkbm9uZQ' }, clientExtensionResults: {} });
const garbage: unknown[] = ['x', 7, true, [], {}, { credentialId: 5 }, { credentialId: 'A'.repeat(1_000_000) }, { id: 'A'.repeat(1_000_000), rawId: 'x', type: 'public-key', response: {}, clientExtensionResults: {} }];

describe('PasskeyService with WebAuthn JSON responses (T-1210, REQ-AUTH-002)', () => {
  it('finds the stored passkey by the WebAuthn id, hands the assertion to the port, and the simulator refuses it', async () => {
    const s = await setup();
    const { credentialId } = await registerUser(s);
    const step1 = await s.passkeys.authenticate({ deviceId: 'iphone-1' });
    let seen: PasskeyAuthenticationResponse | undefined;
    const real = s.port.verifyAuthentication.bind(s.port);
    s.port.verifyAuthentication = async (o, r, stored) => {
      seen = r;
      return real(o, r, stored);
    };
    await expect(s.passkeys.authenticate({ deviceId: 'iphone-1', response: webAuthnAssertion(credentialId) })).rejects.toMatchObject({ code: 'UNAUTHENTICATED', message: 'Passkey assertion rejected' });
    expect(seen).toMatchObject({ id: credentialId });
    expect(step1.options).toBeDefined();
  });

  it('a WebAuthn assertion naming an unknown credential is an unknown passkey, and a registration in that form is refused', async () => {
    const s = await setup();
    await registerUser(s);
    await s.passkeys.authenticate({ deviceId: 'iphone-1' });
    await expect(s.passkeys.authenticate({ deviceId: 'iphone-1', response: webAuthnAssertion('nope') })).rejects.toMatchObject({ message: 'Unknown passkey' });
    const { otpId } = await s.otp.start({ phone: '+972501234568', locale: 'en' });
    const v = await s.otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' });
    await s.passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'd2', deviceName: 'd2' });
    await expect(s.passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'd2', deviceName: 'd2', response: webAuthnRegistration('abc') })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(await s.repo.findUserByPhone('+972501234568')).toBeUndefined();
  });

  it.each(garbage.map((g, i) => [i, g] as const))('a malformed sign-in body #%i is UNAUTHENTICATED, never a crash', async (_i, body) => {
    const s = await setup();
    await registerUser(s);
    await s.passkeys.authenticate({ deviceId: 'iphone-1' });
    await expect(s.passkeys.authenticate({ deviceId: 'iphone-1', response: body as PasskeyAuthenticationResponse })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });
});

describe('registerPasskey and authenticatePasskey over dispatch with untrusted bodies (T-1210)', () => {
  let db: TestDatabase;
  let app: App;
  const call = (url: string, body: unknown, headers: Record<string, string> = {}) => dispatch(app, { method: 'POST', url, headers, rawBody: JSON.stringify(body) });
  beforeAll(async () => {
    db = await createTestDatabase();
    app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example' });
  }, 60_000);
  afterAll(async () => db.close());

  it('answers 401 UNAUTHENTICATED to a malformed or WebAuthn-form registration and sign-in, and still signs in with the simulator form', async () => {
    const { otpId } = (await call('/v1/auth/otp', { phone: '+972501234567' })).body as { otpId: string };
    const { otpSessionToken } = (await call('/v1/auth/otp/verify', { otpId, code: SIM_OTP_CODE })).body as { otpSessionToken: string };
    const auth = { authorization: `Bearer ${otpSessionToken}` };
    const bodies = [...garbage, webAuthnRegistration('abc')];
    for (const response of bodies) {
      await call('/v1/auth/passkeys/register', { deviceId: 'd1', deviceName: 'Noa' }, auth);
      const r = await call('/v1/auth/passkeys/register', { deviceId: 'd1', deviceName: 'Noa', response }, auth);
      expect(r.status).toBe(401);
      expect((r.body as { code: string }).code).toBe('UNAUTHENTICATED');
    }
    const device = new SimPasskeyDevice();
    const o = (await call('/v1/auth/passkeys/register', { deviceId: 'd1', deviceName: 'Noa' }, auth)).body as { options: PasskeyRegistrationOptions };
    const done = await call('/v1/auth/passkeys/register', { deviceId: 'd1', deviceName: 'Noa', response: await device.register(o.options) }, auth);
    expect(done.status).toBe(200);

    for (const response of [...garbage, webAuthnAssertion(device.credentialId)]) {
      await call('/v1/auth/passkeys/authenticate', { deviceId: 'd1' });
      const r = await call('/v1/auth/passkeys/authenticate', { deviceId: 'd1', response });
      expect(r.status).toBe(401);
      expect((r.body as { code: string }).code).toBe('UNAUTHENTICATED');
    }
    const a1 = (await call('/v1/auth/passkeys/authenticate', { deviceId: 'd1' })).body as { options: PasskeyAuthenticationOptions };
    const a2 = await call('/v1/auth/passkeys/authenticate', { deviceId: 'd1', response: await device.authenticate(a1.options) });
    expect(a2.status).toBe(200);
  });
});

// T-1230: two assertions from a cloned authenticator both verify against the stored counter; the write decides.
describe('PasskeyService compare-and-set on the signature counter (T-1230, REQ-AUTH-002)', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await createTestDatabase();
  });
  afterAll(async () => {
    await db.close();
  });

  /** A port whose verifyAuthentication, once armed, waits until `parties` calls have verified, so none writes before all have read. */
  function gatedPort(port: AuthSimulator): { port: AuthSimulator; arm: (parties: number) => void } {
    let parties = 0;
    let waiting = 0;
    let release: () => void = () => undefined;
    let all = Promise.resolve();
    const arm = (n: number): void => {
      parties = n;
      waiting = 0;
      all = new Promise<void>((r) => (release = r));
    };
    const gated = new Proxy(port, {
      get(target, prop) {
        const v = Reflect.get(target, prop) as unknown;
        if (prop === 'verifyAuthentication') {
          return async (...args: Parameters<AuthSimulator['verifyAuthentication']>) => {
            const r = await target.verifyAuthentication(...args);
            if (parties > 0) {
              if (++waiting >= parties) release();
              await all;
            }
            return r;
          };
        }
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    return { port: gated, arm };
  }

  async function stack(phone: string) {
    const clock = fixedClock() as AdvanceableClock;
    const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
    const repo = new PostgresIdentityRepository(db, pii);
    const gate = gatedPort(new AuthSimulator(clock));
    const port = gate.port;
    const otp = new OtpService(port, repo, clock);
    const tokens = new TokenService(repo, await generateSigningKey(), { issuer: 'https://api.zuz.example', audience: 'https://api.zuz.example', clock });
    const passkeys = new PasskeyService(port, repo, tokens, clock, otp);
    const { otpId } = await otp.start({ phone, locale: 'en' });
    const v = await otp.verify({ otpId, code: SIM_OTP_CODE, purpose: 'register' });
    const device = new SimPasskeyDevice();
    const s1 = await passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'x' });
    const s2 = await passkeys.register({ otpSessionToken: v.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'x', response: await device.register(s1.options!) });
    const user = (await repo.findUserByPhone(phone))!;
    return { repo, passkeys, device, user, arm: gate.arm, credentialId: s2.credentialId! };
  }

  const sessionCount = async (): Promise<number> => Number((await db.query<{ n: string }>(`select count(*) as n from identity.session`)).rows[0]!.n);

  it('two assertions of a cloned key at counter 6 against a stored 5: exactly one signs in, the other is 401 with no session, device or event', async () => {
    const s = await stack('+972501230001');
    await s.repo.updatePasskeyCounter(s.credentialId, 5, '2026-10-19T08:00:00.000Z');
    const [oa, ob] = await Promise.all([s.passkeys.authenticate({ deviceId: 'clone-a' }), s.passkeys.authenticate({ deviceId: 'clone-b' })]);
    s.device.cloneCounterTo(5);
    const ra = await s.device.authenticate(oa.options!);
    s.device.cloneCounterTo(5);
    const rb = await s.device.authenticate(ob.options!);
    const before = await sessionCount();
    s.arm(2);
    const results = await Promise.allSettled([s.passkeys.authenticate({ deviceId: 'clone-a', response: ra }), s.passkeys.authenticate({ deviceId: 'clone-b', response: rb })]);
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]!.reason).toMatchObject({ code: 'UNAUTHENTICATED', message: 'Passkey assertion rejected' });
    expect(await sessionCount()).toBe(before + 1);
    // iphone-1 from registration plus the winner's device: the loser's was never upserted.
    expect(await s.repo.listDevices(s.user.partyId)).toHaveLength(2);
    expect((s.passkeys.events as MemoryAuthEvents).items.filter((e) => e.type === 'new_device_sign_in')).toHaveLength(1); // the default sink of a PasskeyService built without one (T-1127)
    expect((await s.repo.findPasskey(s.credentialId))?.counter).toBe(6);
  });

  it('a synced passkey that always reports counter 0 signs in again and again', async () => {
    const s = await stack('+972501230002');
    for (let i = 0; i < 3; i++) {
      const o = await s.passkeys.authenticate({ deviceId: 'iphone-1' });
      s.device.cloneCounterTo(-1);
      const r = await s.device.authenticate(o.options!);
      expect((await s.passkeys.authenticate({ deviceId: 'iphone-1', response: r })).tokens?.accessToken).toBeTruthy();
    }
    expect((await s.repo.findPasskey(s.credentialId))?.counter).toBe(0);
  });
});

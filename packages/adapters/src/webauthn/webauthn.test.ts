// TST-AUTH-001, TST-AUTH-002, TST-AUTH-006 (T-1211): the WebAuthn passkey adapter, driven by a software
// authenticator that makes real CBOR/COSE ceremonies. No network, no simulator.
import { describe, expect, it } from 'vitest';
import { AuthError, fixedClock, isWebAuthnAuthenticationJSON, type AdvanceableClock, type AuthPort, type PasskeyAuthenticationOptions, type PasskeyCredential } from '@zuz/ports';
import { passkeyContract } from '@zuz/ports/contracts';
import { WebAuthnPasskeyAdapter, type WebAuthnPasskeyOptions } from './index.ts';
import { SoftwareAuthenticator, type CeremonyFaults } from './software-authenticator.ts';
import { ConsumedChallenges } from './verify.ts';

const STAGING = 'staging.zuzime.com';
const STAGING_ORIGIN = `https://${STAGING}`;
const APK_A = `android:apk-key-hash:${'A'.repeat(43)}`;
const APK_B = `android:apk-key-hash:${'B'.repeat(43)}`;

const clock = (): AdvanceableClock => fixedClock() as AdvanceableClock;
const adapter = (over: Partial<WebAuthnPasskeyOptions> = {}): WebAuthnPasskeyAdapter =>
  new WebAuthnPasskeyAdapter({ rpId: STAGING, rpName: 'ZuZ staging', origins: [STAGING_ORIGIN], clock: clock(), ...over });

async function enrol(a: WebAuthnPasskeyAdapter, d: SoftwareAuthenticator, faults?: CeremonyFaults): Promise<PasskeyCredential> {
  const options = await a.registrationOptions({ id: 'u_1', name: 'noa@example.com' });
  return a.verifyRegistration(options, await d.register(options, faults));
}

async function signIn(a: WebAuthnPasskeyAdapter, d: SoftwareAuthenticator, stored: PasskeyCredential, faults?: CeremonyFaults) {
  const options = await a.authenticationOptions([stored]);
  return a.verifyAuthentication(options, await d.authenticate(options, faults), stored);
}

// (a) the port contract. The adapter implements the four passkey methods only, and the contract calls just those.
passkeyContract('WebAuthnPasskeyAdapter', () => adapter() as unknown as AuthPort, {
  device: (origin) => new SoftwareAuthenticator(origin),
  origin: STAGING_ORIGIN,
});

describe('WebAuthnPasskeyAdapter', () => {
  it('registers and signs in with an ES256 key, with a counter that counts up', async () => {
    const a = adapter();
    const d = new SoftwareAuthenticator(STAGING_ORIGIN);
    const stored = await enrol(a, d);
    expect(stored.counter).toBe(0);
    expect(stored.credentialId).toBe(d.credentialId);
    expect(await signIn(a, d, stored)).toEqual({ verified: true, newCounter: 1 });
    expect(await signIn(a, d, { ...stored, counter: 1 })).toEqual({ verified: true, newCounter: 2 });
  });

  it('registers and signs in with an EdDSA key', async () => {
    const a = adapter();
    const d = new SoftwareAuthenticator(STAGING_ORIGIN, { alg: -8 });
    const stored = await enrol(a, d);
    expect(await signIn(a, d, stored)).toEqual({ verified: true, newCounter: 1 });
  });

  it('issues options with 32 random challenge bytes, ES256 and EdDSA only, attestation none', async () => {
    const a = adapter();
    const o1 = await a.registrationOptions({ id: 'u_1', name: 'n' });
    const o2 = await a.registrationOptions({ id: 'u_1', name: 'n' });
    expect(Buffer.from(o1.challenge, 'base64url')).toHaveLength(32);
    expect(o1.challenge).not.toBe(o2.challenge);
    expect(o1.rpId).toBe(STAGING);
    expect(o1.attestation).toBe('none');
    expect(o1.pubKeyCredParams.map((p) => p.alg)).toEqual([-7, -8]);
    expect(o1.authenticatorSelection).toEqual({ residentKey: 'required', userVerification: 'required' });
    const ao = await a.authenticationOptions([]);
    expect(Buffer.from(ao.challenge, 'base64url')).toHaveLength(32);
    expect(ao.allowCredentials).toEqual([]);
  });

  it('produces responses in the WebAuthn JSON form with a real CBOR attestation object', async () => {
    const a = adapter();
    const d = new SoftwareAuthenticator(STAGING_ORIGIN);
    const options = await a.registrationOptions({ id: 'u_1', name: 'n' });
    const reg = await d.register(options);
    expect(Buffer.from(reg.response.attestationObject, 'base64url')[0]).toBe(0xa3); // CBOR map of 3
    const stored = await a.verifyRegistration(options, reg);
    expect(isWebAuthnAuthenticationJSON(await d.authenticate(await a.authenticationOptions([stored])))).toBe(true);
  });
});

// (b) refusals
describe('registration refusals (AuthError)', () => {
  const refuse = async (a: WebAuthnPasskeyAdapter, d: SoftwareAuthenticator, faults: CeremonyFaults): Promise<AuthError> => {
    const options = await a.registrationOptions({ id: 'u_1', name: 'n' });
    const e = await a.verifyRegistration(options, await d.register(options, faults)).then(
      () => undefined,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(AuthError);
    return e as AuthError;
  };
  const dev = (): SoftwareAuthenticator => new SoftwareAuthenticator(STAGING_ORIGIN);

  it('refuses an rpIdHash for zuzime.com on a staging adapter, and the reverse (R2 separation)', async () => {
    await refuse(adapter(), dev(), { rpId: 'zuzime.com' });
    const prod = adapter({ rpId: 'zuzime.com', origins: ['https://zuzime.com'] });
    await refuse(prod, new SoftwareAuthenticator('https://zuzime.com'), { rpId: STAGING });
    // and each adapter still accepts its own
    await enrol(prod, new SoftwareAuthenticator('https://zuzime.com'));
  });

  it.each(['https://zuzime.com', 'http://staging.zuzime.com', 'https://evil.example', 'https://staging.zuzime.com.evil.example', 'https://staging.zuzime.com:8443'])('refuses origin %s', async (origin) => {
    await refuse(adapter(), dev(), { origin });
  });

  it('refuses UV clear and UP clear', async () => {
    await refuse(adapter(), dev(), { uv: false });
    await refuse(adapter(), dev(), { up: false });
  });

  it('refuses a webauthn.get clientData on registration', async () => {
    await refuse(adapter(), dev(), { type: 'webauthn.get' });
  });

  it('refuses a challenge other than options.challenge', async () => {
    const e = await refuse(adapter(), dev(), { challenge: Buffer.from('x'.repeat(32)).toString('base64url') });
    expect(e.code).toBe('CHALLENGE_MISMATCH');
  });

  it('refuses an RS256 key as UNSUPPORTED_ALGORITHM', async () => {
    const e = await refuse(adapter(), new SoftwareAuthenticator(STAGING_ORIGIN, { alg: -257 }), {});
    expect(e.code).toBe('UNSUPPORTED_ALGORITHM');
  });

  it('maps a malformed attestationObject to AuthError without quoting it', async () => {
    const a = adapter();
    const d = dev();
    const bad = Buffer.from('SECRET-garbage-not-cbor').toString('base64url');
    const good = await d.register(await a.registrationOptions({ id: 'u_1', name: 'n' }));
    for (const attestationObject of [bad, good.response.attestationObject.slice(0, 40), '']) {
      const o = await a.registrationOptions({ id: 'u_1', name: 'n' });
      const reg = await d.register(o);
      const e = await a.verifyRegistration(o, { ...reg, response: { ...reg.response, attestationObject } }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(AuthError);
      expect((e as AuthError).message).not.toContain('SECRET');
    }
  });

  it("refuses the simulator's private form and non-object bodies", async () => {
    const a = adapter();
    const options = await a.registrationOptions({ id: 'u_1', name: 'n' });
    const simulatorForm = { credentialId: 'abc', publicKey: 'def', clientDataJSON: 'ghi', attestation: 'jkl' };
    await expect(a.verifyRegistration(options, simulatorForm)).rejects.toBeInstanceOf(AuthError);
    for (const junk of [null, undefined, 7, 'x', [], {}, { type: 'public-key' }]) {
      await expect(a.verifyRegistration(options, junk as never)).rejects.toBeInstanceOf(AuthError);
    }
    await expect(a.verifyRegistration(undefined as never, simulatorForm)).rejects.toBeInstanceOf(AuthError);
  });

  it('refuses options that were not issued for this relying party', async () => {
    const a = adapter();
    const options = await a.registrationOptions({ id: 'u_1', name: 'n' });
    const reg = await dev().register(options);
    await expect(a.verifyRegistration({ ...options, rpId: 'zuzime.com' }, reg)).rejects.toBeInstanceOf(AuthError);
  });

  it('refuses a credential id that is not the attested one', async () => {
    const a = adapter();
    const options = await a.registrationOptions({ id: 'u_1', name: 'n' });
    const reg = await dev().register(options);
    const other = Buffer.from('another-credential').toString('base64url');
    await expect(a.verifyRegistration(options, { ...reg, id: other, rawId: other })).rejects.toBeInstanceOf(AuthError);
  });

  it('burns a challenge on the first presentation, even a failed one', async () => {
    const a = adapter();
    const d = dev();
    const options = await a.registrationOptions({ id: 'u_1', name: 'n' });
    await expect(a.verifyRegistration(options, await d.register(options, { uv: false }))).rejects.toBeInstanceOf(AuthError);
    await expect(a.verifyRegistration(options, await d.register(options))).rejects.toMatchObject({ code: 'CHALLENGE_MISMATCH' });
  });
});

describe('assertion refusals ({ verified: false, reason }, never a throw)', () => {
  const setup = async (over: Partial<WebAuthnPasskeyOptions> = {}) => {
    const a = adapter(over);
    const d = new SoftwareAuthenticator(STAGING_ORIGIN);
    return { a, d, stored: await enrol(a, d) };
  };
  const refused = async (faults: CeremonyFaults, stored?: Partial<PasskeyCredential>) => {
    const s = await setup();
    const r = await signIn(s.a, s.d, { ...s.stored, ...stored }, faults);
    expect(r.verified).toBe(false);
    if (!r.verified) expect(r.reason).toEqual(expect.any(String));
    return r;
  };

  it('refuses an rpIdHash for zuzime.com on a staging adapter, and the reverse', async () => {
    await refused({ rpId: 'zuzime.com' });
    const d = new SoftwareAuthenticator('https://zuzime.com');
    const prod = adapter({ rpId: 'zuzime.com', origins: ['https://zuzime.com'] });
    const stored = await enrol(prod, d);
    expect((await signIn(prod, d, stored, { rpId: STAGING })).verified).toBe(false);
    expect((await signIn(prod, d, stored)).verified).toBe(true);
  });

  it.each(['https://zuzime.com', 'http://staging.zuzime.com', 'https://evil.example'])('refuses origin %s', async (origin) => {
    await refused({ origin });
  });

  it('refuses UV clear and UP clear', async () => {
    await refused({ uv: false });
    await refused({ up: false });
  });

  it('refuses a webauthn.create clientData on authentication', async () => {
    await refused({ type: 'webauthn.create' });
  });

  it('refuses a challenge other than options.challenge', async () => {
    await refused({ challenge: Buffer.from('y'.repeat(32)).toString('base64url') });
  });

  it('refuses a counter that goes backwards or repeats', async () => {
    await refused({ counter: 4 }, { counter: 9 });
    await refused({ counter: 9 }, { counter: 9 });
  });

  it('refuses a body that is not a WebAuthn assertion, including the simulator form, without throwing', async () => {
    const { a, stored } = await setup();
    const options = await a.authenticationOptions([stored]);
    const simulatorForm = { credentialId: stored.credentialId, clientDataJSON: 'a', authenticatorData: 'b', signature: 'c', counter: 1 };
    for (const junk of [simulatorForm, null, undefined, 3, 'x', [], {}, { type: 'public-key', id: stored.credentialId }]) {
      expect((await a.verifyAuthentication(options, junk as never, stored)).verified).toBe(false);
    }
  });

  it('refuses malformed members and unusable stored credentials without throwing', async () => {
    const { a, d, stored } = await setup();
    const good = await d.authenticate(await a.authenticationOptions([stored]));
    const variants = [
      { ...good, response: { ...good.response, authenticatorData: 'AAAA' } },
      { ...good, response: { ...good.response, signature: '!!' } },
      { ...good, response: { ...good.response, clientDataJSON: Buffer.from('not json').toString('base64url') } },
    ];
    for (const v of variants) {
      expect((await a.verifyAuthentication(await a.authenticationOptions([stored]), v, stored)).verified).toBe(false);
    }
    for (const bad of [{ publicKey: 'AAAA' }, { publicKey: '' }, { counter: -1 }, { counter: 1.5 }, { counter: Number.NaN }, { credentialId: 'other' }]) {
      const o = await a.authenticationOptions([stored]);
      expect((await a.verifyAuthentication(o, await d.authenticate(o), { ...stored, ...bad })).verified).toBe(false);
    }
    expect((await a.verifyAuthentication(undefined as never, good, stored)).verified).toBe(false);
    expect((await a.verifyAuthentication(await a.authenticationOptions([stored]), good, null as never)).verified).toBe(false);
  });

  it('refuses options issued for another relying party', async () => {
    const { a, d, stored } = await setup();
    const options = await a.authenticationOptions([stored]);
    expect((await a.verifyAuthentication({ ...options, rpId: 'zuzime.com' }, await d.authenticate(options), stored)).verified).toBe(false);
  });

  it('refuses a replay of the same assertion (challenge consumed)', async () => {
    const { a, d, stored } = await setup();
    const options: PasskeyAuthenticationOptions = await a.authenticationOptions([stored]);
    const assertion = await d.authenticate(options);
    expect((await a.verifyAuthentication(options, assertion, stored)).verified).toBe(true);
    expect(await a.verifyAuthentication(options, assertion, stored)).toMatchObject({ verified: false });
  });

  it('does not quote client bytes in a reason', async () => {
    const { a, d, stored } = await setup();
    const options = await a.authenticationOptions([stored]);
    const r = await a.verifyAuthentication(options, await d.authenticate(options, { origin: 'https://SECRET-origin.example' }), stored);
    expect(r).toMatchObject({ verified: false });
    expect(JSON.stringify(r)).not.toContain('SECRET');
  });

  it('refuses an assertion signed by a key other than the stored one', async () => {
    const { a, stored } = await setup();
    const thief = new SoftwareAuthenticator(STAGING_ORIGIN);
    await enrol(a, thief);
    const options = await a.authenticationOptions([stored]);
    const forged = await thief.authenticate(options);
    expect((await a.verifyAuthentication(options, { ...forged, id: stored.credentialId, rawId: stored.credentialId }, stored)).verified).toBe(false);
  });
});

// (c) android origins
describe('android apk-key-hash origins', () => {
  it('accepts a listed hash exactly and refuses any other', async () => {
    const a = adapter({ origins: [STAGING_ORIGIN, APK_A] });
    const phone = new SoftwareAuthenticator(APK_A);
    const stored = await enrol(a, phone);
    expect(await signIn(a, phone, stored)).toMatchObject({ verified: true });
    const other = new SoftwareAuthenticator(APK_B);
    const options = await a.registrationOptions({ id: 'u_2', name: 'n' });
    await expect(a.verifyRegistration(options, await other.register(options))).rejects.toBeInstanceOf(AuthError);
  });

  it('refuses an android origin that is not listed', async () => {
    const a = adapter();
    const options = await a.registrationOptions({ id: 'u_2', name: 'n' });
    await expect(a.verifyRegistration(options, await new SoftwareAuthenticator(APK_A).register(options))).rejects.toBeInstanceOf(AuthError);
    const listedB = adapter({ origins: [APK_B] });
    const o2 = await listedB.registrationOptions({ id: 'u_2', name: 'n' });
    await expect(listedB.verifyRegistration(o2, await new SoftwareAuthenticator(APK_A).register(o2))).rejects.toBeInstanceOf(AuthError);
  });
});

// (d) counters
describe('signature counter', () => {
  it('lets a synced passkey that always reports 0 sign in twice', async () => {
    const a = adapter();
    const d = new SoftwareAuthenticator(STAGING_ORIGIN, { counter: 'synced' });
    const stored = await enrol(a, d);
    expect(stored.counter).toBe(0);
    expect(await signIn(a, d, stored)).toEqual({ verified: true, newCounter: 0 });
    expect(await signIn(a, d, stored)).toEqual({ verified: true, newCounter: 0 });
  });

  it('refuses a credential that once reported a non-zero counter and then reports 0', async () => {
    const a = adapter();
    const d = new SoftwareAuthenticator(STAGING_ORIGIN);
    const stored = await enrol(a, d);
    expect(await signIn(a, d, stored, { counter: 3 })).toEqual({ verified: true, newCounter: 3 });
    expect((await signIn(a, d, { ...stored, counter: 3 }, { counter: 0 })).verified).toBe(false);
  });
});

// (e) constructor
describe('constructor configuration', () => {
  const base = { rpId: STAGING, rpName: 'ZuZ', origins: [STAGING_ORIGIN], clock: clock() };
  const make = (over: Record<string, unknown>) => () => new WebAuthnPasskeyAdapter({ ...base, ...over } as never);
  const messageOf = (f: () => unknown): string => {
    try {
      f();
    } catch (e) {
      return (e as Error).message;
    }
    return '';
  };

  it('accepts a valid configuration, including the rpId itself and a parent-domain rpId', () => {
    expect(make({})).not.toThrow();
    expect(make({ rpId: 'zuzime.com', origins: ['https://zuzime.com', STAGING_ORIGIN, APK_A] })).not.toThrow();
  });

  it.each([
    ['rpId', { rpId: undefined }],
    ['rpId', { rpId: '' }],
    ['rpName', { rpName: '' }],
    ['clock', { clock: undefined }],
    ['origins', { origins: undefined }],
    ['origins', { origins: [] }],
  ])('refuses a missing or empty %s', (field, over) => {
    expect(make(over)).toThrow(new RegExp(field));
  });

  it.each([
    'http://staging.zuzime.com',
    'https://staging.zuzime.com/',
    'https://staging.zuzime.com:8443',
    'https://staging.zuzime.com/path',
    'staging.zuzime.com',
    'https://*.zuzime.com',
    'android:apk-key-hash:short',
    `android:apk-key-hash:${'A'.repeat(44)}`,
    `android:apk-key-hash:${'+'.repeat(43)}`,
    'https://evil.example',
    'https://zuzime.com',
    'https://notstaging.zuzime.com',
    'https://staging.zuzime.com.evil.example',
  ])('refuses origin %s, naming the field and never the value', (origin) => {
    const message = messageOf(make({ origins: [STAGING_ORIGIN, origin] }));
    expect(message).toMatch(/origins/);
    expect(message).not.toContain(origin);
  });

  it('refuses a malformed rpId without echoing it', () => {
    for (const rpId of ['https://staging.zuzime.com', 'Staging.ZuZime.com', 'a b']) {
      const message = messageOf(make({ rpId }));
      expect(message).toMatch(/rpId/);
      expect(message).not.toContain(rpId);
    }
  });
});

describe('ConsumedChallenges', () => {
  it('refuses a repeat, expires after the TTL, and fails closed when full of live entries', () => {
    const c = clock();
    const m = new ConsumedChallenges(c, 60_000, 3);
    expect(m.take('a')).toBe('taken');
    expect(m.take('a')).toBe('reused');
    expect(m.take('b')).toBe('taken');
    expect(m.take('c')).toBe('taken');
    expect(m.take('d')).toBe('full');
    expect(m.size).toBe(3);
    c.advance(60_001);
    expect(m.take('d')).toBe('taken');
    expect(m.size).toBe(1);
  });
});

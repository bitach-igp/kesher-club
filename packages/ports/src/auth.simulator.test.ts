import { describe, expect, it } from 'vitest';
import { otpContract, passkeyContract } from './auth.contract.ts';
import { AuthError, passkeyCredentialId, type PasskeyAuthenticationResponse, type PasskeyRegistrationResponse, type WebAuthnAuthenticationJSON, type WebAuthnRegistrationJSON } from './auth.ts';
import { AuthSimulator, SIM_OTP_CODE, SIM_OTP_OUTAGE_PHONE, SimPasskeyDevice } from './auth.simulator.ts';
import { fixedClock, type AdvanceableClock } from './base.ts';

// authContract = otpContract + passkeyContract; the simulator runs them as two suites.
otpContract('simulator', () => new AuthSimulator(), {
  otpCode: () => SIM_OTP_CODE,
  now: (port) => (port as AuthSimulator).clock.now(),
  outagePhone: SIM_OTP_OUTAGE_PHONE,
});
passkeyContract('simulator', () => new AuthSimulator(), {
  device: (origin) => new SimPasskeyDevice(origin),
  origin: 'https://zuz.example',
});

const webAuthnRegistration = (over: Record<string, unknown> = {}): WebAuthnRegistrationJSON =>
  ({ id: 'cred-1', rawId: 'cred-1', type: 'public-key', response: { clientDataJSON: 'e30', attestationObject: 'o2NmbXRkbm9uZQ' }, clientExtensionResults: {}, ...over }) as WebAuthnRegistrationJSON;
const webAuthnAssertion = (over: Record<string, unknown> = {}): WebAuthnAuthenticationJSON =>
  ({ id: 'cred-1', rawId: 'cred-1', type: 'public-key', response: { clientDataJSON: 'e30', authenticatorData: 'AAAA', signature: 'MEUC' }, clientExtensionResults: {}, ...over }) as WebAuthnAuthenticationJSON;
const big = 'A'.repeat(1_000_000);
const malformedRegistrations: unknown[] = [
  undefined, null, 'x', 7, [], {}, { credentialId: 1 }, { credentialId: 'c', publicKey: 'p', clientDataJSON: 'e30' },
  { credentialId: 'c', publicKey: 'p', clientDataJSON: big, attestation: 'a' },
  webAuthnRegistration({ response: { clientDataJSON: big, attestationObject: 'a' } }),
  webAuthnRegistration({ response: { clientDataJSON: 5, attestationObject: 'a' } }),
  webAuthnRegistration({ response: null }),
];
const malformedAssertions: unknown[] = [
  undefined, null, 'x', 7, [], {}, { credentialId: 1 }, { credentialId: 'c', clientDataJSON: 'e30', authenticatorData: 'a', signature: 's', counter: 'x' },
  { credentialId: big, clientDataJSON: 'e30', authenticatorData: 'a', signature: 's', counter: 1 },
  webAuthnAssertion({ response: { clientDataJSON: 'e30', authenticatorData: big, signature: 's' } }),
  webAuthnAssertion({ response: { clientDataJSON: 'e30', authenticatorData: 7, signature: 's' } }),
];

describe('AuthSimulator and WebAuthn JSON responses (T-1210)', () => {
  it('refuses a WebAuthn JSON registration with an AuthError, never a TypeError', async () => {
    const sim = new AuthSimulator();
    const options = await sim.registrationOptions({ id: 'u', name: 'n' });
    await expect(sim.verifyRegistration(options, webAuthnRegistration())).rejects.toMatchObject({ name: 'AuthError', code: 'BAD_SIGNATURE' });
  });

  it('refuses a WebAuthn JSON assertion naming a stored credential with { verified: false }', async () => {
    const sim = new AuthSimulator();
    const device = new SimPasskeyDevice();
    const options = await sim.registrationOptions({ id: 'u', name: 'n' });
    const stored = await sim.verifyRegistration(options, await device.register(options));
    const authOptions = await sim.authenticationOptions([stored]);
    const result = await sim.verifyAuthentication(authOptions, webAuthnAssertion({ id: stored.credentialId, rawId: stored.credentialId }), stored);
    expect(result.verified).toBe(false);
  });

  it.each(malformedRegistrations.map((m, i) => [i, m] as const))('a malformed registration body #%i is an AuthError', async (_i, body) => {
    const sim = new AuthSimulator();
    const options = await sim.registrationOptions({ id: 'u', name: 'n' });
    const err = await sim.verifyRegistration(options, body as PasskeyRegistrationResponse).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AuthError);
  });

  it.each(malformedAssertions.map((m, i) => [i, m] as const))('a malformed assertion body #%i is { verified: false }', async (_i, body) => {
    const sim = new AuthSimulator();
    const device = new SimPasskeyDevice();
    const options = await sim.registrationOptions({ id: 'u', name: 'n' });
    const stored = await sim.verifyRegistration(options, await device.register(options));
    const authOptions = await sim.authenticationOptions([stored]);
    expect(await sim.verifyAuthentication(authOptions, body as PasskeyAuthenticationResponse, stored)).toMatchObject({ verified: false });
  });

  it('a well-formed registration with a bad publicKey is BAD_SIGNATURE, not a DOMException', async () => {
    const sim = new AuthSimulator();
    const options = await sim.registrationOptions({ id: 'u', name: 'n' });
    const response = { ...(await new SimPasskeyDevice().register(options)), publicKey: 'AAAA' };
    await expect(sim.verifyRegistration(options, response)).rejects.toMatchObject({ name: 'AuthError', code: 'BAD_SIGNATURE' });
  });

  it('an assertion against a stored credential with a bad publicKey is { verified: false }', async () => {
    const sim = new AuthSimulator();
    const device = new SimPasskeyDevice();
    const options = await sim.registrationOptions({ id: 'u', name: 'n' });
    const stored = await sim.verifyRegistration(options, await device.register(options));
    const authOptions = await sim.authenticationOptions([stored]);
    expect(await sim.verifyAuthentication(authOptions, await device.authenticate(authOptions), { ...stored, publicKey: 'AAAA' })).toMatchObject({ verified: false });
  });

  it('the counter that counts is the signed one: an unsigned counter field cannot lift a replay', async () => {
    const sim = new AuthSimulator();
    const device = new SimPasskeyDevice();
    const options = await sim.registrationOptions({ id: 'u', name: 'n' });
    const stored = await sim.verifyRegistration(options, await device.register(options));
    const authOptions = await sim.authenticationOptions([stored]);
    const assertion = await device.authenticate(authOptions);
    const result = await sim.verifyAuthentication(authOptions, { ...assertion, counter: 999_999 }, { ...stored, counter: 5 });
    expect(result).toMatchObject({ verified: false, reason: 'counter replay' });
  });

  it('a clientDataJSON that is not JSON is a CHALLENGE_MISMATCH, not a SyntaxError', async () => {
    const sim = new AuthSimulator();
    const device = new SimPasskeyDevice();
    const options = await sim.registrationOptions({ id: 'u', name: 'n' });
    const response = { ...(await device.register(options)), clientDataJSON: Buffer.from('not json').toString('base64url') };
    await expect(sim.verifyRegistration(options, response)).rejects.toMatchObject({ code: 'CHALLENGE_MISMATCH' });
  });
});

describe('passkeyCredentialId (T-1210)', () => {
  it('reads credentialId from the simulator form and id from the WebAuthn JSON form', async () => {
    const device = new SimPasskeyDevice();
    const sim = new AuthSimulator();
    const options = await sim.registrationOptions({ id: 'u', name: 'n' });
    const response = await device.register(options);
    expect(passkeyCredentialId(response)).toBe(device.credentialId);
    expect(passkeyCredentialId(webAuthnRegistration({ id: 'abc' }))).toBe('abc');
    expect(passkeyCredentialId(webAuthnAssertion({ id: 'xyz' }))).toBe('xyz');
  });

  it('is undefined for anything else, including an oversized id', () => {
    for (const bad of [undefined, null, 'x', 7, [], {}, { credentialId: 5 }, { credentialId: big }, webAuthnAssertion({ id: big })]) expect(passkeyCredentialId(bad)).toBeUndefined();
  });
});

describe('AuthSimulator specifics', () => {
  it('expires an OTP after five minutes (REQ-AUTH-001)', async () => {
    const clock = fixedClock() as AdvanceableClock;
    const sim = new AuthSimulator(clock);
    const { otpId } = await sim.startOtp('+15551234567');
    clock.advance(5 * 60_000 + 1);
    await expect(sim.verifyOtp(otpId, SIM_OTP_CODE)).rejects.toMatchObject({ code: 'OTP_EXPIRED' });
  });

  it('refuses a passkey ceremony from a foreign origin', async () => {
    const sim = new AuthSimulator();
    const options = await sim.registrationOptions({ id: 'u', name: 'n' });
    const phishing = new SimPasskeyDevice('https://zuz-login.example');
    await expect(sim.verifyRegistration(options, await phishing.register(options))).rejects.toMatchObject({ code: 'CHALLENGE_MISMATCH' });
  });
});

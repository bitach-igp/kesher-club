// AuthPort contract suite (TST-AUTH-001/002 at the port layer). Runs on the simulator every PR.
import { describe, expect, it } from 'vitest';
import type { AuthPort, PasskeyAuthenticationOptions, PasskeyRegistrationOptions, PasskeyRegistrationResponse, PasskeyAuthenticationResponse } from './auth.ts';
import { AuthError, isWebAuthnJSON } from './auth.ts';

/** A fake authenticator the passkey suite can drive. */
export interface ContractDevice {
  register(o: PasskeyRegistrationOptions): Promise<PasskeyRegistrationResponse>;
  authenticate(o: PasskeyAuthenticationOptions): Promise<PasskeyAuthenticationResponse>;
}

export interface OtpContractOptions {
  /** How the test obtains the OTP code the port sent (simulator: lastCode; sandbox: a test number's fixed code). */
  otpCode: (port: AuthPort) => string;
  /** The port's own clock, so expiry is measured on the port's time (simulator: its fixed clock). Default: real time. */
  now?: (port: AuthPort) => Date;
  outagePhone?: string;
}

export interface PasskeyContractOptions {
  /** Builds a fake authenticator that performs its ceremonies as `origin`. */
  device: (origin: string) => ContractDevice;
  /** An origin the port accepts for its rpId. */
  origin: string;
}

export type AuthContractOptions = OtpContractOptions & PasskeyContractOptions;

/** Both suites: what a port that does phone OTP and passkeys must pass. A passkey-only adapter runs `passkeyContract` alone. */
export function authContract(name: string, make: () => AuthPort, opts: AuthContractOptions): void {
  otpContract(name, make, opts);
  passkeyContract(name, make, opts);
}

export function otpContract(name: string, make: () => AuthPort, opts: OtpContractOptions): void {
  describe(`AuthPort OTP contract: ${name}`, () => {
    it('starts an OTP with a 5-minute expiry and 5 attempts', async () => {
      const port = make();
      const clock = (): number => (opts.now?.(port) ?? new Date()).getTime();
      const before = clock();
      const start = await port.startOtp('+972501234567');
      const after = clock();
      expect(start.attemptsAllowed).toBe(5);
      const expiresAt = Date.parse(start.expiresAt);
      expect(expiresAt).toBeGreaterThanOrEqual(before + 5 * 60_000);
      expect(expiresAt).toBeLessThanOrEqual(after + 5 * 60_000);
    });

    it('verifies the right code once and refuses the wrong one, counting attempts down', async () => {
      const port = make();
      const { otpId } = await port.startOtp('+972501234567');
      const wrong = await port.verifyOtp(otpId, '000000');
      expect(wrong.verified).toBe(false);
      expect(wrong.attemptsLeft).toBe(4);
      const right = await port.verifyOtp(otpId, opts.otpCode(port));
      expect(right.verified).toBe(true);
      expect(right.otpSessionToken).toBeTruthy();
      await expect(port.verifyOtp(otpId, opts.otpCode(port))).rejects.toBeInstanceOf(AuthError);
    });

    it('exhausts after five wrong codes', async () => {
      const port = make();
      const { otpId } = await port.startOtp('+972501234567');
      for (let i = 0; i < 4; i++) await port.verifyOtp(otpId, '111111');
      await expect(port.verifyOtp(otpId, '111111')).rejects.toMatchObject({ code: 'OTP_ATTEMPTS_EXHAUSTED' });
    });

    if (opts.outagePhone) {
      it('surfaces an SMS provider outage as PROVIDER_UNAVAILABLE', async () => {
        await expect(make().startOtp(opts.outagePhone!)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      });
    }
  });
}

const B64URL = /^[A-Za-z0-9_-]+$/;

export function passkeyContract(name: string, make: () => AuthPort, opts: PasskeyContractOptions): void {
  const device = (): ContractDevice => opts.device(opts.origin);
  describe(`AuthPort passkey contract: ${name}`, () => {
    it('registers a passkey with ES256/EdDSA only and verifies a signed challenge', async () => {
      const port = make();
      const options = await port.registrationOptions({ id: 'u_1', name: 'noa@example.com' });
      expect(options.pubKeyCredParams.map((p) => p.alg)).toEqual([-7, -8]);
      expect(options.authenticatorSelection).toEqual({ residentKey: 'required', userVerification: 'required' });
      const cred = await port.verifyRegistration(options, await device().register(options));
      expect(cred.userId).toBe('u_1');
      expect(cred.counter).toBe(0);
    });

    it('issues registration options that PublicKeyCredential.parseCreationOptionsFromJSON reads', async () => {
      const port = make();
      const options = await port.registrationOptions({ id: 'u_9', name: 'noa@example.com' });
      expect(options.challenge).toMatch(B64URL);
      expect(options.rp.id).toBe(options.rpId);
      expect(options.rp.name).toBe(options.rpName);
      expect(options.user).toEqual({ id: Buffer.from('u_9').toString('base64url'), name: 'noa@example.com', displayName: expect.any(String) });
      expect(options.pubKeyCredParams).toEqual([
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -8 },
      ]);
      expect(options.timeout).toBe(options.timeoutMs);
      expect(options.authenticatorSelection).toEqual({ residentKey: 'required', userVerification: 'required' });
      expect(options.attestation).toBe('none');
    });

    it('issues authentication options that PublicKeyCredential.parseRequestOptionsFromJSON reads', async () => {
      const port = make();
      const regOptions = await port.registrationOptions({ id: 'u_8', name: 'x' });
      const stored = await port.verifyRegistration(regOptions, await device().register(regOptions));
      const options = await port.authenticationOptions([stored]);
      expect(options.challenge).toMatch(B64URL);
      expect(options.rpId).toBe(regOptions.rpId);
      expect(options.timeout).toBe(options.timeoutMs);
      expect(options.userVerification).toBe('required');
      expect(options.allowCredentials).toEqual([{ id: stored.credentialId, type: 'public-key' }]);
    });

    it('refuses a ceremony performed from a foreign origin', async () => {
      const port = make();
      const options = await port.registrationOptions({ id: 'u_7', name: 'x' });
      const phishing = opts.device('https://zuz-login.example');
      await expect(port.verifyRegistration(options, await phishing.register(options))).rejects.toBeInstanceOf(AuthError);
    });

    it('rejects a reused registration challenge', async () => {
      const port = make();
      const options = await port.registrationOptions({ id: 'u_1', name: 'noa' });
      const response = await device().register(options);
      await port.verifyRegistration(options, response);
      await expect(port.verifyRegistration(options, response)).rejects.toMatchObject({ code: 'CHALLENGE_MISMATCH' });
    });

    it('authenticates with the stored credential and detects counter replay', async () => {
      const port = make();
      const authenticator = device();
      const regOptions = await port.registrationOptions({ id: 'u_2', name: 'dani' });
      const stored = await port.verifyRegistration(regOptions, await authenticator.register(regOptions));
      const authOptions = await port.authenticationOptions([stored]);
      const assertion = await authenticator.authenticate(authOptions);
      const result = await port.verifyAuthentication(authOptions, assertion, stored);
      expect(result.verified).toBe(true);
      if (!result.verified) return;
      expect(result.newCounter).toBeGreaterThan(stored.counter);
      // A replay of the same assertion (same challenge, same counter) must fail.
      const replay = await port.verifyAuthentication(authOptions, assertion, { ...stored, counter: result.newCounter });
      expect(replay.verified).toBe(false);
    });

    it('refuses a fresh, validly signed assertion whose counter does not exceed the stored one', async () => {
      const port = make();
      const authenticator = device();
      const regOptions = await port.registrationOptions({ id: 'u_6', name: 'dani' });
      const stored = await port.verifyRegistration(regOptions, await authenticator.register(regOptions));
      const firstOptions = await port.authenticationOptions([stored]);
      const result = await port.verifyAuthentication(firstOptions, await authenticator.authenticate(firstOptions), stored);
      expect(result.verified).toBe(true);
      if (!result.verified) return;
      const freshOptions = await port.authenticationOptions([stored]);
      const second = await authenticator.authenticate(freshOptions);
      const replay = await port.verifyAuthentication(freshOptions, second, { ...stored, counter: result.newCounter + 1000 });
      expect(replay.verified).toBe(false);
    });

    it('rejects an assertion signed by a different key', async () => {
      const port = make();
      const honest = device();
      const thief = device();
      const regOptions = await port.registrationOptions({ id: 'u_3', name: 'x' });
      const stored = await port.verifyRegistration(regOptions, await honest.register(regOptions));
      await thief.register(await port.registrationOptions({ id: 'u_4', name: 'y' }));
      const authOptions = await port.authenticationOptions([stored]);
      const stolen = await thief.authenticate(authOptions);
      const forged: PasskeyAuthenticationResponse = isWebAuthnJSON(stolen) ? { ...stolen, id: stored.credentialId, rawId: stored.credentialId } : { ...stolen, credentialId: stored.credentialId };
      expect((await port.verifyAuthentication(authOptions, forged, stored)).verified).toBe(false);
    });
  });
}

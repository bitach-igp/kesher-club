// Stateful AuthPort simulator with real ES256 signatures (WebCrypto), so the API's passkey logic is
// exercised end to end without a browser. Deterministic fixtures:
//   phone "+15550000001"      -> PROVIDER_UNAVAILABLE on startOtp (SMS provider outage)
//   every other phone         -> OTP code "246810" (never logged; tests read it from `lastCode`)
//   SimPasskeyDevice           -> an in-memory authenticator that signs challenges and counts.

import { webcrypto as crypto } from 'node:crypto';
import { addMs, type Clock, fixedClock } from './base.ts';
import {
  AuthError,
  type AuthPort,
  type OtpStart,
  type OtpVerify,
  type PasskeyAuthenticationOptions,
  type PasskeyAuthenticationResponse,
  type PasskeyCredential,
  type PasskeyRegistrationOptions,
  type PasskeyRegistrationResponse,
  type SimulatorAuthenticationResponse,
  type SimulatorRegistrationResponse,
  isSimulatorAuthentication,
  isSimulatorRegistration,
} from './auth.ts';

const OTP_TTL_MS = 5 * 60_000;
const OTP_ATTEMPTS = 5;
export const SIM_OTP_CODE = '246810';
export const SIM_OTP_OUTAGE_PHONE = '+15550000001';
const RP_ID = 'zuz.example';
const ES256: EcKeyImportParams = { name: 'ECDSA', namedCurve: 'P-256' };
const SIGN: EcdsaParams = { name: 'ECDSA', hash: 'SHA-256' };

const b64u = (b: ArrayBuffer | Uint8Array): string => Buffer.from(new Uint8Array(b)).toString('base64url');
const fromB64u = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'base64url'));
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

interface OtpState {
  phone: string;
  code: string;
  expiresAt: Date;
  attemptsLeft: number;
}

export class AuthSimulator implements AuthPort {
  private readonly otps = new Map<string, OtpState>();
  private readonly issuedChallenges = new Set<string>();
  private seq = 0;
  /** Test hook: the last OTP code issued (a real adapter never exposes this). */
  lastCode: string | undefined;

  readonly clock: Clock;
  constructor(clock: Clock = fixedClock()) {
    this.clock = clock;
  }

  async startOtp(phoneE164: string): Promise<OtpStart> {
    if (phoneE164 === SIM_OTP_OUTAGE_PHONE) throw new AuthError('PROVIDER_UNAVAILABLE', 'Simulated SMS outage');
    if (!/^\+[1-9]\d{6,14}$/.test(phoneE164)) throw new AuthError('OTP_UNKNOWN', 'Phone must be E.164');
    const otpId = `otp_${++this.seq}`;
    const expiresAt = addMs(this.clock.now(), OTP_TTL_MS);
    this.otps.set(otpId, { phone: phoneE164, code: SIM_OTP_CODE, expiresAt, attemptsLeft: OTP_ATTEMPTS });
    this.lastCode = SIM_OTP_CODE;
    return { otpId, expiresAt: expiresAt.toISOString(), attemptsAllowed: OTP_ATTEMPTS };
  }

  async verifyOtp(otpId: string, code: string): Promise<OtpVerify> {
    const s = this.otps.get(otpId);
    if (!s) throw new AuthError('OTP_UNKNOWN', 'Unknown OTP id');
    if (this.clock.now() > s.expiresAt) {
      this.otps.delete(otpId);
      throw new AuthError('OTP_EXPIRED', 'OTP expired');
    }
    if (s.attemptsLeft <= 0) throw new AuthError('OTP_ATTEMPTS_EXHAUSTED', 'No attempts left');
    s.attemptsLeft -= 1;
    if (code !== s.code) {
      if (s.attemptsLeft === 0) {
        this.otps.delete(otpId);
        throw new AuthError('OTP_ATTEMPTS_EXHAUSTED', 'No attempts left');
      }
      return { verified: false, attemptsLeft: s.attemptsLeft };
    }
    this.otps.delete(otpId);
    return { verified: true, attemptsLeft: s.attemptsLeft, otpSessionToken: `otps_${otpId}_${s.phone}` };
  }

  async registrationOptions(user: { id: string; name: string }): Promise<PasskeyRegistrationOptions> {
    const challenge = this.newChallenge();
    return {
      challenge,
      rpId: RP_ID,
      rpName: 'Zuz',
      userId: user.id,
      userName: user.name,
      rp: { id: RP_ID, name: 'Zuz' },
      user: { id: b64u(utf8(user.id)), name: user.name, displayName: user.name },
      attestation: 'none',
      timeout: 60_000,
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -8 },
      ],
      timeoutMs: 60_000,
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    };
  }

  async verifyRegistration(options: PasskeyRegistrationOptions, response: PasskeyRegistrationResponse): Promise<PasskeyCredential> {
    // The simulator speaks only its own form; a WebAuthn JSON (or any other) body is refused, never parsed.
    if (!isSimulatorRegistration(response)) throw new AuthError('BAD_SIGNATURE', 'Registration response is not in the simulator form');
    this.consumeChallenge(options.challenge, response.clientDataJSON);
    let ok: boolean;
    try {
      const key = await importKey(response.publicKey);
      ok = await crypto.subtle.verify(SIGN, key, fromB64u(response.attestation), utf8(options.challenge));
    } catch {
      ok = false;
    }
    if (!ok) throw new AuthError('BAD_SIGNATURE', 'Attestation signature invalid');
    return {
      credentialId: response.credentialId,
      publicKey: response.publicKey,
      counter: 0,
      userId: options.userId,
      createdAt: this.clock.now().toISOString(),
    };
  }

  async authenticationOptions(allow: readonly PasskeyCredential[]): Promise<PasskeyAuthenticationOptions> {
    return {
      challenge: this.newChallenge(),
      rpId: RP_ID,
      timeoutMs: 60_000,
      timeout: 60_000,
      userVerification: 'required',
      allowCredentials: allow.map((c) => ({ id: c.credentialId, type: 'public-key' as const })),
    };
  }

  async verifyAuthentication(
    options: PasskeyAuthenticationOptions,
    response: PasskeyAuthenticationResponse,
    stored: PasskeyCredential,
  ): Promise<{ verified: true; newCounter: number } | { verified: false; reason: string }> {
    if (!isSimulatorAuthentication(response)) return { verified: false, reason: 'assertion is not in the simulator form' };
    if (response.credentialId !== stored.credentialId) return { verified: false, reason: 'credential mismatch' };
    try {
      this.consumeChallenge(options.challenge, response.clientDataJSON);
    } catch (e) {
      return { verified: false, reason: (e as Error).message };
    }
    try {
      const key = await importKey(stored.publicKey);
      const signed = new Uint8Array([...fromB64u(response.authenticatorData), ...utf8(response.clientDataJSON)]);
      if (!(await crypto.subtle.verify(SIGN, key, fromB64u(response.signature), signed))) return { verified: false, reason: 'bad signature' };
    } catch {
      return { verified: false, reason: 'bad signature' };
    }
    // The counter that counts is the one inside the signed authenticatorData (`rpId|uv|N`), never the unsigned field.
    const signedCounter = Number(Buffer.from(response.authenticatorData, 'base64url').toString('utf8').split('|')[2]);
    if (!Number.isSafeInteger(signedCounter) || signedCounter < 0) return { verified: false, reason: 'authenticatorData has no counter' };
    if (signedCounter <= stored.counter && !(signedCounter === 0 && stored.counter === 0)) return { verified: false, reason: 'counter replay' };
    return { verified: true, newCounter: signedCounter };
  }

  private newChallenge(): string {
    const c = b64u(crypto.getRandomValues(new Uint8Array(32)));
    this.issuedChallenges.add(c);
    return c;
  }

  private consumeChallenge(challenge: string, clientDataJSON: string): void {
    let data: { challenge?: string; origin?: string };
    try {
      const parsed: unknown = JSON.parse(Buffer.from(clientDataJSON, 'base64url').toString('utf8'));
      if (typeof parsed !== 'object' || parsed === null) throw new Error('not an object');
      data = parsed as { challenge?: string; origin?: string };
    } catch {
      throw new AuthError('CHALLENGE_MISMATCH', 'clientDataJSON is not valid');
    }
    if (data.challenge !== challenge || !this.issuedChallenges.has(challenge)) throw new AuthError('CHALLENGE_MISMATCH', 'Challenge unknown or reused');
    if (data.origin !== `https://${RP_ID}` && data.origin !== `https://app.${RP_ID}`) throw new AuthError('CHALLENGE_MISMATCH', 'Origin not allowed');
    this.issuedChallenges.delete(challenge);
  }
}

async function importKey(spkiB64u: string): Promise<CryptoKey> {
  try {
    return await crypto.subtle.importKey('spki', fromB64u(spkiB64u), ES256, true, ['verify']);
  } catch {
    throw new AuthError('UNSUPPORTED_ALGORITHM', 'Only ES256 keys are accepted');
  }
}

/** An in-memory authenticator for tests and the simulator panel: one key pair, a signature counter. */
export class SimPasskeyDevice {
  private keys: CryptoKeyPair | undefined;
  private counter = 0;
  readonly credentialId = b64u(crypto.getRandomValues(new Uint8Array(16)));

  readonly origin: string;
  constructor(origin = `https://${RP_ID}`) {
    this.origin = origin;
  }

  async register(options: PasskeyRegistrationOptions): Promise<SimulatorRegistrationResponse> {
    this.keys = await crypto.subtle.generateKey(ES256, true, ['sign', 'verify']);
    const publicKey = b64u(await crypto.subtle.exportKey('spki', this.keys.publicKey));
    const attestation = b64u(await crypto.subtle.sign(SIGN, this.keys.privateKey, utf8(options.challenge)));
    return { credentialId: this.credentialId, publicKey, clientDataJSON: this.clientData(options.challenge, 'webauthn.create'), attestation, transports: ['internal'] };
  }

  async authenticate(options: PasskeyAuthenticationOptions): Promise<SimulatorAuthenticationResponse> {
    if (!this.keys) throw new Error('register first');
    this.counter += 1;
    const clientDataJSON = this.clientData(options.challenge, 'webauthn.get');
    const authenticatorData = b64u(utf8(`${options.rpId}|uv|${this.counter}`));
    const signed = new Uint8Array([...fromB64u(authenticatorData), ...utf8(clientDataJSON)]);
    const signature = b64u(await crypto.subtle.sign(SIGN, this.keys.privateKey, signed));
    return { credentialId: this.credentialId, clientDataJSON, authenticatorData, signature, counter: this.counter };
  }

  /** Test hook: clone the device state onto another "device" (simulates a cloned authenticator). */
  cloneCounterTo(n: number): void {
    this.counter = n;
  }

  private clientData(challenge: string, type: string): string {
    return Buffer.from(JSON.stringify({ type, challenge, origin: this.origin })).toString('base64url');
  }
}

// WebAuthn passkey adapter (T-1211, REQ-AUTH-001/002/006): the four passkey methods of AuthPort over
// `@simplewebauthn/server`, attestation none, ES256 and EdDSA only. No OTP here (T-1213 composes it).
//
// Single use of a challenge has two layers. The API's ceremony table (`takeCeremony`) is what makes a
// challenge single-use across instances, and the options always come from that table, never from the
// client. This adapter also remembers the challenges it consumed in this process (bounded, expiring
// after the 60 s ceremony TTL), so the port contract's reuse test holds on a single instance.
import { randomBytes } from 'node:crypto';
import type { AuthPort, PasskeyAuthenticationOptions, PasskeyAuthenticationResponse, PasskeyCredential, PasskeyRegistrationOptions, PasskeyRegistrationResponse } from '@zuz/ports';
import { ConsumedChallenges, validateConfig, verifyAuthentication, verifyRegistration, type WebAuthnConfig } from './verify.ts';

/** The four passkey methods of AuthPort; the OTP methods belong to another adapter. */
export type PasskeyPort = Pick<AuthPort, 'registrationOptions' | 'verifyRegistration' | 'authenticationOptions' | 'verifyAuthentication'>;

export type WebAuthnPasskeyOptions = WebAuthnConfig;

const CEREMONY_TIMEOUT_MS = 60_000;
const newChallenge = (): string => randomBytes(32).toString('base64url');

export class WebAuthnPasskeyAdapter implements PasskeyPort {
  private readonly cfg: WebAuthnConfig;
  private readonly consumed: ConsumedChallenges;

  /** Every field is required and there are no defaults: a missing or malformed one throws, naming the field. */
  constructor(options: WebAuthnPasskeyOptions) {
    this.cfg = validateConfig(options);
    this.consumed = new ConsumedChallenges(this.cfg.clock);
  }

  async registrationOptions(user: { id: string; name: string }): Promise<PasskeyRegistrationOptions> {
    return {
      challenge: newChallenge(),
      rpId: this.cfg.rpId,
      rpName: this.cfg.rpName,
      userId: user.id,
      userName: user.name,
      rp: { id: this.cfg.rpId, name: this.cfg.rpName },
      user: { id: Buffer.from(user.id, 'utf8').toString('base64url'), name: user.name, displayName: user.name },
      attestation: 'none',
      timeout: CEREMONY_TIMEOUT_MS,
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -8 },
      ],
      timeoutMs: CEREMONY_TIMEOUT_MS,
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    };
  }

  verifyRegistration(options: PasskeyRegistrationOptions, response: PasskeyRegistrationResponse): Promise<PasskeyCredential> {
    return verifyRegistration(this.cfg, this.consumed, options, response);
  }

  async authenticationOptions(allow: readonly PasskeyCredential[]): Promise<PasskeyAuthenticationOptions> {
    return {
      challenge: newChallenge(),
      rpId: this.cfg.rpId,
      timeoutMs: CEREMONY_TIMEOUT_MS,
      timeout: CEREMONY_TIMEOUT_MS,
      userVerification: 'required',
      allowCredentials: allow.map((c) => ({ id: c.credentialId, type: 'public-key' as const })),
    };
  }

  verifyAuthentication(
    options: PasskeyAuthenticationOptions,
    response: PasskeyAuthenticationResponse,
    stored: PasskeyCredential,
  ): Promise<{ verified: true; newCounter: number } | { verified: false; reason: string }> {
    return verifyAuthentication(this.cfg, this.consumed, options, response, stored);
  }
}

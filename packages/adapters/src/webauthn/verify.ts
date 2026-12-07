// Verification for the WebAuthn passkey adapter (T-1211, REQ-AUTH-001/002/006): configuration checks,
// the in-process consumed-challenge memory, and the two ceremonies over `@simplewebauthn/server`.
// Everything the client sends is untrusted: library errors are caught and mapped to fixed messages,
// never quoting the client's bytes, and nothing here throws a non-AuthError out of a ceremony.
import { verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import { decodeAttestationObject, decodeCredentialPublicKey, isoBase64URL, parseAuthenticatorData } from '@simplewebauthn/server/helpers';
import {
  AuthError,
  isWebAuthnAuthenticationJSON,
  isWebAuthnRegistrationJSON,
  type Clock,
  type PasskeyAuthenticationOptions,
  type PasskeyAuthenticationResponse,
  type PasskeyCredential,
  type PasskeyRegistrationOptions,
  type PasskeyRegistrationResponse,
} from '@zuz/ports';

/** COSE algorithms accepted: ES256 and EdDSA only (no RS256, Tab 3 section 8 weak-crypto gate). */
export const ALLOWED_COSE_ALGS: readonly number[] = [-7, -8];

/** A ceremony lives 60 s (the API's ceremony table TTL); the consumed-challenge memory matches it. */
export const CEREMONY_TTL_MS = 60_000;
/** The consumed-challenge memory never holds more than this many live entries; when full it fails closed. */
export const MAX_CONSUMED_CHALLENGES = 10_000;

export interface WebAuthnConfig {
  /** The WebAuthn RP ID: a lowercase ASCII host name. */
  rpId: string;
  rpName: string;
  /** Allowed origins: `https://<host>` (host is the rpId or under it) or `android:apk-key-hash:<43 base64url chars>`. */
  origins: readonly string[];
  clock: Clock;
}

const HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const HTTPS_ORIGIN = /^https:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)$/;
const ANDROID_ORIGIN = /^android:apk-key-hash:[A-Za-z0-9_-]{43}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/**
 * Checks and copies the configuration. Missing configuration crashes (AGENTS.md): every field is
 * required, there are no defaults, and a message names the field, never the value.
 */
export function validateConfig(config: WebAuthnConfig): WebAuthnConfig {
  const c = config as Partial<WebAuthnConfig> | undefined;
  const fail = (field: string, why: string): never => {
    throw new Error(`WebAuthnPasskeyAdapter: ${field} ${why}`);
  };
  if (typeof c !== 'object' || c === null) return fail('config', 'is required');
  const { rpId, rpName, origins, clock } = c;
  if (typeof rpId !== 'string' || rpId.length === 0) return fail('rpId', 'is required');
  if (rpId.length > 253 || !HOST.test(rpId)) return fail('rpId', 'must be a lowercase ASCII host name');
  if (typeof rpName !== 'string' || rpName.trim().length === 0) return fail('rpName', 'is required');
  if (typeof clock !== 'object' || clock === null || typeof clock.now !== 'function') return fail('clock', 'is required');
  if (!Array.isArray(origins) || origins.length === 0) return fail('origins', 'must be a non-empty list');
  const seen: string[] = [];
  for (const origin of origins as unknown[]) {
    if (typeof origin !== 'string') return fail('origins', 'must hold strings');
    if (ANDROID_ORIGIN.test(origin)) {
      seen.push(origin);
      continue;
    }
    const m = HTTPS_ORIGIN.exec(origin);
    if (!m) return fail('origins', 'must hold only https://<host> or android:apk-key-hash:<43 base64url chars> origins');
    const host = m[1] ?? '';
    if (host !== rpId && !host.endsWith(`.${rpId}`)) return fail('origins', 'must hold only hosts that are the rpId or under it');
    seen.push(origin);
  }
  return { rpId, rpName, origins: Object.freeze([...new Set(seen)]), clock };
}

type ChallengeTake = 'taken' | 'reused' | 'full';

/**
 * The challenges this process has consumed, so one instance refuses a reused ceremony even if the
 * caller's ceremony table did not (the table is what makes it single-use across instances). Entries
 * expire after the ceremony TTL and the memory is bounded: when it is full of live entries it fails
 * closed rather than forgetting one.
 */
export class ConsumedChallenges {
  private readonly seen = new Map<string, number>();
  private readonly clock: Clock;
  private readonly ttlMs: number;
  private readonly max: number;

  constructor(clock: Clock, ttlMs: number = CEREMONY_TTL_MS, max: number = MAX_CONSUMED_CHALLENGES) {
    this.clock = clock;
    this.ttlMs = ttlMs;
    this.max = max;
  }

  /** Records the challenge as consumed. `reused` when it already was; `full` when the memory cannot take another. */
  take(challenge: string): ChallengeTake {
    const now = this.clock.now().getTime();
    for (const [c, expiresAt] of this.seen) {
      if (expiresAt > now) break; // insertion order is expiry order: the rest are live
      this.seen.delete(c);
    }
    if (this.seen.has(challenge)) return 'reused';
    if (this.seen.size >= this.max) return 'full';
    this.seen.set(challenge, now + this.ttlMs);
    return 'taken';
  }

  get size(): number {
    return this.seen.size;
  }
}

/** The challenge a client claims in its clientDataJSON, or undefined when that is not readable. */
function claimedChallenge(clientDataJSON: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(isoBase64URL.toUTF8String(clientDataJSON));
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const c = (parsed as { challenge?: unknown }).challenge;
    return typeof c === 'string' ? c : undefined;
  } catch {
    return undefined;
  }
}

function libraryCode(e: unknown): string | undefined {
  if (typeof e !== 'object' || e === null) return undefined;
  const code = (e as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function libraryMessage(e: unknown): string {
  return e instanceof Error ? e.message : '';
}

/** The COSE algorithm in a creation response's attested key, or undefined when it cannot be read (the library then refuses it). */
function attestedAlg(attestationObject: string): number | undefined {
  try {
    const authData = decodeAttestationObject(isoBase64URL.toBuffer(attestationObject)).get('authData');
    const key = parseAuthenticatorData(authData).credentialPublicKey;
    if (!key) return undefined;
    const alg = decodeCredentialPublicKey(key).get(3 as never) as unknown;
    return typeof alg === 'number' ? alg : undefined;
  } catch {
    return undefined;
  }
}

function checkOptionsIssuedHere(cfg: WebAuthnConfig, challenge: unknown, rpId: unknown): string {
  if (rpId !== cfg.rpId || typeof challenge !== 'string' || !BASE64URL.test(challenge)) {
    throw new AuthError('CHALLENGE_MISMATCH', 'Options were not issued for this relying party');
  }
  return challenge;
}

/** Verifies a WebAuthn creation response (attestation none) and returns the credential to store. */
export async function verifyRegistration(
  cfg: WebAuthnConfig,
  consumed: ConsumedChallenges,
  options: PasskeyRegistrationOptions,
  response: PasskeyRegistrationResponse,
): Promise<PasskeyCredential> {
  if (!isWebAuthnRegistrationJSON(response)) throw new AuthError('BAD_SIGNATURE', 'Registration response is not a WebAuthn creation response');
  const challenge = checkOptionsIssuedHere(cfg, (options as { challenge?: unknown } | undefined)?.challenge, (options as { rpId?: unknown } | undefined)?.rpId);
  if (claimedChallenge(response.response.clientDataJSON) !== challenge) throw new AuthError('CHALLENGE_MISMATCH', 'Challenge does not match the options');
  // Burn the challenge on the first presentation, successful or not: a second attempt needs fresh options.
  const taken = consumed.take(challenge);
  if (taken === 'reused') throw new AuthError('CHALLENGE_MISMATCH', 'Challenge unknown or reused');
  if (taken === 'full') throw new AuthError('PROVIDER_UNAVAILABLE', 'Too many ceremonies in flight');

  const alg = attestedAlg(response.response.attestationObject);
  if (alg !== undefined && !ALLOWED_COSE_ALGS.includes(alg)) throw new AuthError('UNSUPPORTED_ALGORITHM', 'Only ES256 and EdDSA keys are accepted');

  let verified;
  try {
    verified = await verifyRegistrationResponse({
      response: {
        id: response.id,
        rawId: response.rawId,
        type: 'public-key',
        clientExtensionResults: {},
        response: {
          clientDataJSON: response.response.clientDataJSON,
          attestationObject: response.response.attestationObject,
          ...(response.response.transports ? { transports: [...response.response.transports] as never } : {}),
        },
      },
      expectedChallenge: challenge,
      expectedOrigin: [...cfg.origins],
      expectedRPID: cfg.rpId,
      requireUserPresence: true,
      requireUserVerification: true,
      supportedAlgorithmIDs: [...ALLOWED_COSE_ALGS],
    });
  } catch (e) {
    const code = libraryCode(e);
    if (code === 'UNEXPECTED_ORIGIN') throw new AuthError('CHALLENGE_MISMATCH', 'Origin not allowed');
    if (code === 'UNEXPECTED_RP_ID') throw new AuthError('BAD_SIGNATURE', 'RP ID hash does not match this relying party');
    if (libraryMessage(e).startsWith('Unexpected public key alg')) throw new AuthError('UNSUPPORTED_ALGORITHM', 'Only ES256 and EdDSA keys are accepted');
    throw new AuthError('BAD_SIGNATURE', 'Registration response rejected');
  }
  if (!verified.verified) throw new AuthError('BAD_SIGNATURE', 'Registration response rejected');
  const { credential, fmt } = verified.registrationInfo;
  if (fmt !== 'none') throw new AuthError('BAD_SIGNATURE', 'Only attestation none is accepted');
  // The id the client names must be the id the authenticator attested.
  if (credential.id !== response.id) throw new AuthError('BAD_SIGNATURE', 'Credential id does not match the attested id');
  return {
    credentialId: credential.id,
    publicKey: isoBase64URL.fromBuffer(credential.publicKey),
    counter: credential.counter,
    userId: options.userId,
    createdAt: cfg.clock.now().toISOString(),
  };
}

export type AuthenticationResult = { verified: true; newCounter: number } | { verified: false; reason: string };

const no = (reason: string): AuthenticationResult => ({ verified: false, reason });

function authenticationReason(e: unknown): string {
  const code = libraryCode(e);
  if (code === 'UNEXPECTED_ORIGIN') return 'origin not allowed';
  if (code === 'UNEXPECTED_RP_ID') return 'rp id hash does not match';
  const m = libraryMessage(e);
  if (m.startsWith('Response counter value')) return 'counter replay';
  if (m.startsWith('User verification')) return 'user verification required';
  if (m.startsWith('User not present')) return 'user presence required';
  if (m.startsWith('Unexpected authentication response type')) return 'wrong ceremony type';
  return 'assertion rejected';
}

/** Verifies a WebAuthn assertion against the stored credential. Never throws: any failure is `{ verified: false }`. */
export async function verifyAuthentication(
  cfg: WebAuthnConfig,
  consumed: ConsumedChallenges,
  options: PasskeyAuthenticationOptions,
  response: PasskeyAuthenticationResponse,
  stored: PasskeyCredential,
): Promise<AuthenticationResult> {
  try {
    if (!isWebAuthnAuthenticationJSON(response)) return no('assertion is not a WebAuthn assertion');
    if (typeof stored !== 'object' || stored === null || typeof stored.credentialId !== 'string' || typeof stored.publicKey !== 'string') return no('stored credential is unusable');
    if (!Number.isSafeInteger(stored.counter) || stored.counter < 0) return no('stored credential is unusable');
    if (response.id !== stored.credentialId || response.rawId !== stored.credentialId) return no('credential mismatch');
    const o = options as { challenge?: unknown; rpId?: unknown } | undefined;
    if (o?.rpId !== cfg.rpId || typeof o.challenge !== 'string' || !BASE64URL.test(o.challenge)) return no('options were not issued for this relying party');
    const challenge = o.challenge;
    if (claimedChallenge(response.response.clientDataJSON) !== challenge) return no('challenge mismatch');
    const taken = consumed.take(challenge);
    if (taken === 'reused') return no('challenge unknown or reused');
    if (taken === 'full') return no('too many ceremonies in flight');

    const result = await verifyAuthenticationResponse({
      response: {
        id: response.id,
        rawId: response.rawId,
        type: 'public-key',
        clientExtensionResults: {},
        response: {
          clientDataJSON: response.response.clientDataJSON,
          authenticatorData: response.response.authenticatorData,
          signature: response.response.signature,
          ...(response.response.userHandle !== undefined ? { userHandle: response.response.userHandle } : {}),
        },
      },
      expectedChallenge: challenge,
      expectedOrigin: [...cfg.origins],
      expectedRPID: cfg.rpId,
      requireUserVerification: true,
      credential: { id: stored.credentialId, publicKey: isoBase64URL.toBuffer(stored.publicKey), counter: stored.counter },
    });
    if (!result.verified) return no('bad signature');
    const n = result.authenticationInfo.newCounter;
    // Defence in depth over the library's own check: the counter must rise, except synced passkeys that report 0 against a stored 0.
    if (!Number.isSafeInteger(n) || n < 0) return no('authenticatorData has no counter');
    if (n <= stored.counter && !(n === 0 && stored.counter === 0)) return no('counter replay');
    return { verified: true, newCounter: n };
  } catch (e) {
    return no(authenticationReason(e));
  }
}

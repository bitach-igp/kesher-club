// Test helper (T-1211), not exported from the package index: an in-process authenticator that makes
// real WebAuthn ceremonies. Registration builds a CBOR attestationObject (fmt none, authData =
// SHA-256(rpId) | flags | counter | AAGUID | credential id | COSE key); authentication signs
// authData | SHA-256(clientDataJSON) with the key (DER ECDSA for ES256). Responses are shaped as
// `PublicKeyCredential.toJSON()` returns them. CBOR comes from `@simplewebauthn/server/helpers`.
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import type { PasskeyAuthenticationOptions, PasskeyRegistrationOptions, WebAuthnAuthenticationJSON, WebAuthnRegistrationJSON } from '@zuz/ports';

export type SoftwareAlg = -7 | -8 | -257;

export interface SoftwareAuthenticatorOptions {
  /** Key type: ES256 (default), EdDSA, or RS256 (only to prove the adapter refuses it). */
  alg?: SoftwareAlg;
  /** `counting` (default) reports 1, 2, 3...; `synced` reports 0 every time, as a synced passkey does. */
  counter?: 'counting' | 'synced';
}

/** Per-ceremony faults a test injects; each leaves the rest of the ceremony well-formed. */
export interface CeremonyFaults {
  /** The rpId the authenticator hashes into authData (default: the options' rpId). */
  rpId?: string;
  /** The origin written in clientDataJSON (default: the device's origin). */
  origin?: string;
  /** clientDataJSON `type` (default: webauthn.create / webauthn.get). */
  type?: string;
  /** The challenge written in clientDataJSON (default: the options' challenge). */
  challenge?: string;
  up?: boolean;
  uv?: boolean;
  /** The counter reported in authData for an assertion (default: the device's own). */
  counter?: number;
}

const sha256 = (b: Uint8Array | string): Buffer => createHash('sha256').update(b).digest();
const b64u = (b: Uint8Array): string => Buffer.from(b).toString('base64url');

export class SoftwareAuthenticator {
  readonly credentialId = b64u(randomBytes(16));
  readonly origin: string;
  private readonly alg: SoftwareAlg;
  private readonly mode: 'counting' | 'synced';
  private privateKey: KeyObject | undefined;
  private cose: Uint8Array | undefined;
  private count = 0;

  constructor(origin: string, opts: SoftwareAuthenticatorOptions = {}) {
    this.origin = origin;
    this.alg = opts.alg ?? -7;
    this.mode = opts.counter ?? 'counting';
  }

  async register(options: PasskeyRegistrationOptions, faults: CeremonyFaults = {}): Promise<WebAuthnRegistrationJSON> {
    this.makeKey();
    const rpId = faults.rpId ?? options.rp.id;
    const credId = Buffer.from(this.credentialId, 'base64url');
    const idLen = Buffer.alloc(2);
    idLen.writeUInt16BE(credId.length);
    const authData = Buffer.concat([
      sha256(rpId),
      Buffer.from([flags({ up: faults.up ?? true, uv: faults.uv ?? true, at: true, backup: this.mode === 'synced' })]),
      Buffer.alloc(4), // a new credential's counter is 0
      Buffer.alloc(16), // AAGUID: all zero, as for attestation none
      idLen,
      credId,
      this.cose ?? Buffer.alloc(0),
    ]);
    const attestationObject = isoCBOR.encode(
      new Map<string, string | Map<never, never> | Uint8Array>([
        ['fmt', 'none'],
        ['attStmt', new Map<never, never>()],
        ['authData', authData],
      ]),
    );
    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
      response: { clientDataJSON: this.clientData(faults.type ?? 'webauthn.create', faults.challenge ?? options.challenge, faults.origin), attestationObject: b64u(attestationObject), transports: ['internal'] },
    };
  }

  async authenticate(options: PasskeyAuthenticationOptions, faults: CeremonyFaults = {}): Promise<WebAuthnAuthenticationJSON> {
    if (!this.privateKey) throw new Error('register first');
    if (this.mode === 'counting') this.count += 1;
    const reported = faults.counter ?? (this.mode === 'counting' ? this.count : 0);
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(reported);
    const authData = Buffer.concat([sha256(faults.rpId ?? options.rpId), Buffer.from([flags({ up: faults.up ?? true, uv: faults.uv ?? true, backup: this.mode === 'synced' })]), counter]);
    const clientDataJSON = this.clientData(faults.type ?? 'webauthn.get', faults.challenge ?? options.challenge, faults.origin);
    const data = Buffer.concat([authData, sha256(Buffer.from(clientDataJSON, 'base64url'))]);
    // ES256 signs DER-encoded (node's default); EdDSA takes no digest.
    const signature = this.alg === -8 ? sign(null, data, this.privateKey) : sign('sha256', data, this.privateKey);
    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
      response: { clientDataJSON, authenticatorData: b64u(authData), signature: b64u(signature), userHandle: Buffer.from('u').toString('base64url') },
    };
  }

  private makeKey(): void {
    if (this.alg === -8) {
      const { privateKey, publicKey } = generateKeyPairSync('ed25519');
      const x = Buffer.from(publicKey.export({ format: 'jwk' }).x ?? '', 'base64url');
      this.privateKey = privateKey;
      this.cose = isoCBOR.encode(new Map<number, number | Uint8Array>([[1, 1], [3, -8], [-1, 6], [-2, x]]));
    } else if (this.alg === -257) {
      const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const jwk = publicKey.export({ format: 'jwk' });
      this.privateKey = privateKey;
      this.cose = isoCBOR.encode(new Map<number, number | Uint8Array>([[1, 3], [3, -257], [-1, Buffer.from(jwk.n ?? '', 'base64url')], [-2, Buffer.from(jwk.e ?? '', 'base64url')]]));
    } else {
      const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const jwk = publicKey.export({ format: 'jwk' });
      this.privateKey = privateKey;
      this.cose = isoCBOR.encode(new Map<number, number | Uint8Array>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x ?? '', 'base64url')], [-3, Buffer.from(jwk.y ?? '', 'base64url')]]));
    }
  }

  private clientData(type: string, challenge: string, origin: string | undefined): string {
    return Buffer.from(JSON.stringify({ type, challenge, origin: origin ?? this.origin, crossOrigin: false })).toString('base64url');
  }
}

function flags(f: { up: boolean; uv: boolean; at?: boolean; backup?: boolean }): number {
  // bit 0 UP, bit 2 UV, bit 3 BE, bit 4 BS, bit 6 AT
  return (f.up ? 0x01 : 0) | (f.uv ? 0x04 : 0) | (f.backup ? 0x08 | 0x10 : 0) | (f.at ? 0x40 : 0);
}

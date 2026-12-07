// Envelope sealing of an evidence document (T-1216, owner decision O5). Each document gets a fresh random 32-byte data key; the bytes are
// sealed with it (AES-256-GCM) and the data key is wrapped (AES-256-GCM) under DOCUMENT_KEK. Both seals carry the associated data
// `identity.qualification_evidence:<documentId>`, so neither a ciphertext nor a wrapped key opens under another document's id, and a wrapped
// key swapped in from another document fails. Layout of each output: `version ‖ iv ‖ body ‖ tag`. The ciphertext goes to the DocumentStore
// port; the wrapped key and `keyId` go to the database. This module never logs, and its errors never carry bytes, keys or key ids.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Secret } from '@zuz/domain';
import { decodeKey } from './pii.ts';

const VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const DATA_KEY_BYTES = 32;
/** What sealing adds to the plaintext length: version byte, iv and tag. A port's byte cap applies to the ciphertext, so the plaintext cap is smaller by this. */
export const SEAL_OVERHEAD = 1 + IV_BYTES + TAG_BYTES;
export const BLOB_AAD_PREFIX = 'identity.qualification_evidence:';
/** Names the KEK that wrapped a data key; recorded beside the wrapped key so a later rotation can tell them apart. Never derived from key material. */
export const DEFAULT_KEK_ID = 'document-kek-1';

export class BlobSealError extends Error {
  constructor(reason: string) {
    super(`Evidence blob could not be opened: ${reason}`);
    this.name = 'BlobSealError';
  }
}

export interface SealedBlob {
  ciphertext: Buffer;
  wrappedKey: Buffer;
  keyId: string;
}

export interface BlobSealer {
  /** Seals `bytes` for `documentId` under a fresh data key. */
  sealBlob(bytes: Uint8Array, ctx: { documentId: string }): SealedBlob;
  /** Opens what `sealBlob` produced for the same document; throws BlobSealError on any tampering, mismatch, truncation or unknown version. */
  openBlob(sealed: { ciphertext: Uint8Array; wrappedKey: Uint8Array }, ctx: { documentId: string }): Buffer;
}

function seal(key: Buffer, plain: Uint8Array, aad: string): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([Buffer.of(VERSION), iv, body, cipher.getAuthTag()]);
}

function open(key: Buffer, sealed: Uint8Array, aad: string): Buffer {
  const buf = Buffer.from(sealed);
  if (buf.length < 1 + IV_BYTES + TAG_BYTES) throw new BlobSealError('too short');
  if (buf[0] !== VERSION) throw new BlobSealError('unknown version');
  const decipher = createDecipheriv('aes-256-gcm', key, buf.subarray(1, 1 + IV_BYTES), { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(buf.subarray(buf.length - TAG_BYTES));
  try {
    // GCM authenticates in final(): nothing is returned unless the whole value verifies.
    return Buffer.concat([decipher.update(buf.subarray(1 + IV_BYTES, buf.length - TAG_BYTES)), decipher.final()]);
  } catch {
    throw new BlobSealError('authentication failed');
  }
}

export function createBlobSealer(opts: { kek: Secret; keyId?: string }): BlobSealer {
  const kek = decodeKey(opts.kek);
  const keyId = opts.keyId ?? DEFAULT_KEK_ID;
  const aadOf = (documentId: string) => `${BLOB_AAD_PREFIX}${documentId}`;
  return {
    sealBlob(bytes, { documentId }) {
      const dataKey = randomBytes(DATA_KEY_BYTES);
      try {
        const aad = aadOf(documentId);
        return { ciphertext: seal(dataKey, bytes, aad), wrappedKey: seal(kek, dataKey, aad), keyId };
      } finally {
        dataKey.fill(0);
      }
    },
    openBlob({ ciphertext, wrappedKey }, { documentId }) {
      const aad = aadOf(documentId);
      const dataKey = open(kek, wrappedKey, aad);
      try {
        if (dataKey.length !== DATA_KEY_BYTES) throw new BlobSealError('authentication failed');
        return open(dataKey, ciphertext, aad);
      } finally {
        dataKey.fill(0);
      }
    },
  };
}

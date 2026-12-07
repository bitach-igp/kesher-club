// T-1216: envelope sealing of evidence documents. Keys are generated at runtime; nothing here is a real secret.
import { randomBytes } from 'node:crypto';
import { Secret } from '@zuz/domain';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { BlobSealError, createBlobSealer, DEFAULT_KEK_ID } from './blob.ts';

const key = () => new Secret(randomBytes(32).toString('base64'));
const doc = (c: string) => `doc_${c.repeat(26)}`;
const sealer = createBlobSealer({ kek: key() });
const PLAIN = Buffer.from('%PDF-1.7 fixture evidence bytes, not a real document');

describe('blob sealing (T-1216)', () => {
  it('seals under a fresh data key and round-trips', () => {
    const a = sealer.sealBlob(PLAIN, { documentId: doc('a') });
    const b = sealer.sealBlob(PLAIN, { documentId: doc('a') });
    expect(a.keyId).toBe(DEFAULT_KEK_ID);
    expect(a.ciphertext.equals(b.ciphertext)).toBe(false);
    expect(a.wrappedKey.equals(b.wrappedKey)).toBe(false);
    expect(a.ciphertext[0]).toBe(1);
    // version 1 + iv 12 + data key 32 + tag 16
    expect(a.wrappedKey.length).toBe(61);
    expect(a.ciphertext.length).toBe(1 + 12 + PLAIN.length + 16);
    expect(a.ciphertext.includes(PLAIN)).toBe(false);
    expect(sealer.openBlob(a, { documentId: doc('a') }).equals(PLAIN)).toBe(true);
    expect(sealer.openBlob(b, { documentId: doc('a') }).equals(PLAIN)).toBe(true);
  });

  it('takes the key id it is told', () => {
    expect(createBlobSealer({ kek: key(), keyId: 'kek-test-9' }).sealBlob(PLAIN, { documentId: doc('a') }).keyId).toBe('kek-test-9');
  });

  it('refuses the wrong document id, a swapped wrapped key, a flipped bit, a truncation and an unknown version', () => {
    const s = sealer.sealBlob(PLAIN, { documentId: doc('a') });
    const other = sealer.sealBlob(PLAIN, { documentId: doc('a') });
    expect(() => sealer.openBlob(s, { documentId: doc('b') })).toThrow(BlobSealError);
    expect(() => sealer.openBlob({ ciphertext: s.ciphertext, wrappedKey: other.wrappedKey }, { documentId: doc('a') })).toThrow(BlobSealError);
    // a wrapped key from another document, even with the right document id on the call
    const elsewhere = sealer.sealBlob(PLAIN, { documentId: doc('c') });
    expect(() => sealer.openBlob({ ciphertext: s.ciphertext, wrappedKey: elsewhere.wrappedKey }, { documentId: doc('a') })).toThrow(BlobSealError);

    const flipped = Buffer.from(s.ciphertext);
    flipped[20] = flipped[20]! ^ 0x01;
    expect(() => sealer.openBlob({ ciphertext: flipped, wrappedKey: s.wrappedKey }, { documentId: doc('a') })).toThrow(BlobSealError);
    const flippedKey = Buffer.from(s.wrappedKey);
    flippedKey[20] = flippedKey[20]! ^ 0x01;
    expect(() => sealer.openBlob({ ciphertext: s.ciphertext, wrappedKey: flippedKey }, { documentId: doc('a') })).toThrow(BlobSealError);

    expect(() => sealer.openBlob({ ciphertext: s.ciphertext.subarray(0, s.ciphertext.length - 1), wrappedKey: s.wrappedKey }, { documentId: doc('a') })).toThrow(BlobSealError);
    expect(() => sealer.openBlob({ ciphertext: s.ciphertext.subarray(0, 20), wrappedKey: s.wrappedKey }, { documentId: doc('a') })).toThrow(/too short/);
    expect(() => sealer.openBlob({ ciphertext: s.ciphertext, wrappedKey: s.wrappedKey.subarray(0, s.wrappedKey.length - 1) }, { documentId: doc('a') })).toThrow(BlobSealError);

    const v2 = Buffer.from(s.ciphertext);
    v2[0] = 2;
    expect(() => sealer.openBlob({ ciphertext: v2, wrappedKey: s.wrappedKey }, { documentId: doc('a') })).toThrow(/unknown version/);
    const v2k = Buffer.from(s.wrappedKey);
    v2k[0] = 2;
    expect(() => sealer.openBlob({ ciphertext: s.ciphertext, wrappedKey: v2k }, { documentId: doc('a') })).toThrow(/unknown version/);
  });

  it('refuses a ciphertext sealed under another KEK', () => {
    const s = sealer.sealBlob(PLAIN, { documentId: doc('a') });
    expect(() => createBlobSealer({ kek: key() }).openBlob(s, { documentId: doc('a') })).toThrow(BlobSealError);
  });

  it('its errors carry no bytes, key material or key id', () => {
    const kek = key();
    const s1 = createBlobSealer({ kek, keyId: 'kek-SECRET-77' });
    const s = s1.sealBlob(PLAIN, { documentId: doc('a') });
    const e = (() => {
      try {
        s1.openBlob(s, { documentId: doc('b') });
      } catch (x) {
        return x as Error;
      }
      throw new Error('should have thrown');
    })();
    const text = `${e.message} ${e.stack ?? ''}`;
    for (const needle of ['PDF', 'kek-SECRET-77', kek.reveal(), s.wrappedKey.toString('base64'), s.ciphertext.toString('base64')]) expect(text).not.toContain(needle);
  });

  it('property: round-trips any bytes, and the ciphertext holds no 16-byte window of the plaintext', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 16, maxLength: 2048 }), (bytes) => {
        const s = sealer.sealBlob(bytes, { documentId: doc('p') });
        expect(sealer.openBlob(s, { documentId: doc('p') }).equals(Buffer.from(bytes))).toBe(true);
        const hay = Buffer.concat([s.ciphertext, s.wrappedKey]);
        for (let i = 0; i + 16 <= bytes.length; i++) {
          if (hay.includes(Buffer.from(bytes.subarray(i, i + 16)))) return false;
        }
        return true;
      }),
      { numRuns: 60 },
    );
  });

  it('the empty document seals and opens', () => {
    const s = sealer.sealBlob(new Uint8Array(0), { documentId: doc('e') });
    expect(sealer.openBlob(s, { documentId: doc('e') }).length).toBe(0);
  });
});

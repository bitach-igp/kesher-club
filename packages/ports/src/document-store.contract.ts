// Port contract suite. The simulator runs it on every PR; a real adapter would run it against its sandbox.
// An adapter that fails it cannot be switched on. Contract (T-1215): bytes in are bytes out, the hash is of the
// bytes GIVEN (the ciphertext), idempotent by key, typed errors, nothing stored on a refusal, copies not aliases.

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DocumentStoreError, type DocumentStorePort, type PutDocumentInput } from './document-store.ts';

const sha256Hex = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
const id = (c: string): string => `doc_${c.repeat(26)}`;

const input = (documentId: string, over: Partial<PutDocumentInput> = {}): PutDocumentInput => ({
  documentId,
  bytes: Uint8Array.from({ length: 64 }, (_, i) => (i * 7 + 3) % 256),
  contentType: 'application/pdf',
  keyId: 'key-test-1',
  ...over,
});

/**
 * `advanceClock` moves the implementation's clock forward, for an implementation that has one (the simulator's injected `now`); a real
 * adapter has none, and the replay case then simply waits a moment of real time.
 */
export function documentStoreContract(name: string, make: () => DocumentStorePort, advanceClock?: () => void): void {
  describe(`DocumentStorePort contract: ${name}`, () => {
    it('declares a positive byte cap', () => {
      expect(make().maxBytes).toBeGreaterThan(0);
    });

    it('stores and returns the same bytes, content type, key id, size and the SHA-256 of the bytes given', async () => {
      const port = make();
      const i = input(id('a'), { contentType: 'image/png', keyId: 'key-xyz' });
      const put = await port.put(i, 'put-key-0001');
      expect(put).toMatchObject({ documentId: id('a'), contentType: 'image/png', keyId: 'key-xyz', size: 64 });
      expect(put.sha256).toBe(sha256Hex(i.bytes));
      expect(put.sha256).toMatch(/^[0-9a-f]{64}$/);
      const got = await port.get(id('a'));
      expect(Array.from(got.bytes)).toEqual(Array.from(i.bytes));
      expect(got).toMatchObject({ contentType: 'image/png', keyId: 'key-xyz', size: 64, sha256: put.sha256 });
      expect(got.storedAt).toBe(put.storedAt);
    });

    it('is idempotent: the same key and bytes return the same document and store nothing new', async () => {
      const port = make();
      const a = await port.put(input(id('b')), 'put-key-0002');
      const b = await port.put(input(id('b')), 'put-key-0002');
      expect(b).toEqual(a);
    });

    it('answers CONFLICT for the same key with other bytes, and for the same document id under another key', async () => {
      const port = make();
      const first = await port.put(input(id('c')), 'put-key-0003');
      const other = input(id('c'), { bytes: new Uint8Array([9, 9, 9]) });
      await expect(port.put(other, 'put-key-0003')).rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(port.put(input(id('c')), 'put-key-0004')).rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(port.put(input(id('d')), 'put-key-0003')).rejects.toMatchObject({ code: 'CONFLICT' });
      // The first document is untouched.
      expect(await port.head(id('c'))).toEqual(first);
      expect(Array.from((await port.get(id('c'))).bytes)).toEqual(Array.from(input(id('c')).bytes));
    });

    it('a replay later returns the original storedAt: nothing is overwritten (T-1216)', async () => {
      const port = make();
      const first = await port.put(input(id('l')), 'put-key-0012');
      if (advanceClock) advanceClock();
      else await new Promise((r) => setTimeout(r, 20));
      const replay = await port.put(input(id('l')), 'put-key-0012');
      expect(replay.storedAt).toBe(first.storedAt);
      expect(replay).toEqual(first);
      expect((await port.head(id('l'))).storedAt).toBe(first.storedAt);
    });

    it('answers CONFLICT for the same key and bytes under another content type or key id, and keeps the first (T-1216)', async () => {
      const port = make();
      const first = await port.put(input(id('m'), { contentType: 'application/pdf', keyId: 'key-test-1' }), 'put-key-0013');
      await expect(port.put(input(id('m'), { contentType: 'image/png' }), 'put-key-0013')).rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(port.put(input(id('m'), { keyId: 'key-test-2' }), 'put-key-0013')).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(await port.head(id('m'))).toEqual(first);
    });

    it('a CONFLICT message and stack carry no key id, the stored one or the offered one (T-1216)', async () => {
      const port = make();
      await port.put(input(id('n'), { keyId: 'key-STORED-91' }), 'put-key-0014');
      const e = await port.put(input(id('n'), { keyId: 'key-OFFERED-77' }), 'put-key-0014').catch((x: unknown) => x);
      expect(e).toBeInstanceOf(DocumentStoreError);
      expect((e as DocumentStoreError).code).toBe('CONFLICT');
      const text = `${(e as Error).message} ${(e as Error).stack ?? ''}`;
      expect(text).not.toContain('key-STORED-91');
      expect(text).not.toContain('key-OFFERED-77');
    });

    it('answers NOT_FOUND for get and head of an unknown id', async () => {
      const port = make();
      await expect(port.get(id('e'))).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(port.head(id('e'))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('head returns the metadata without the bytes', async () => {
      const port = make();
      const put = await port.put(input(id('f')), 'put-key-0005');
      const head = await port.head(id('f'));
      expect(head).toEqual(put);
      expect('bytes' in head).toBe(false);
    });

    it('answers TOO_LARGE over maxBytes (and stores nothing), accepts exactly maxBytes', async () => {
      const port = make();
      await expect(port.put(input(id('g'), { bytes: new Uint8Array(port.maxBytes + 1).fill(1) }), 'put-key-0006')).rejects.toMatchObject({ code: 'TOO_LARGE' });
      await expect(port.head(id('g'))).rejects.toMatchObject({ code: 'NOT_FOUND' });
      const ok = await port.put(input(id('h'), { bytes: new Uint8Array(port.maxBytes).fill(2) }), 'put-key-0007');
      expect(ok.size).toBe(port.maxBytes);
    });

    it('answers INVALID for empty bytes, an unsupported content type or an empty key id, and stores nothing', async () => {
      const port = make();
      await expect(port.put(input(id('i'), { bytes: new Uint8Array(0) }), 'put-key-0008')).rejects.toMatchObject({ code: 'INVALID' });
      await expect(port.put(input(id('i'), { contentType: 'text/html' as never }), 'put-key-0008')).rejects.toMatchObject({ code: 'INVALID' });
      await expect(port.put(input(id('i'), { keyId: '' }), 'put-key-0008')).rejects.toMatchObject({ code: 'INVALID' });
      await expect(port.head(id('i'))).rejects.toMatchObject({ code: 'NOT_FOUND' });
      // The refused attempts did not burn the idempotency key.
      expect((await port.put(input(id('i')), 'put-key-0008')).documentId).toBe(id('i'));
    });

    it('answers INVALID for a document id outside ^doc_[a-z]{26}$ on every method', async () => {
      const port = make();
      const bads = ['', 'doc_', 'doc_abc', `doc_${'a'.repeat(25)}`, `doc_${'a'.repeat(27)}`, `doc_${'A'.repeat(26)}`, `doc_${'1'.repeat(26)}`, `xxx_${'a'.repeat(26)}`, ` doc_${'a'.repeat(26)}`, `doc_${'a'.repeat(26)}\n`];
      for (const bad of bads) {
        await expect(port.put(input(bad), 'put-key-0009'), JSON.stringify(bad)).rejects.toMatchObject({ code: 'INVALID' });
        await expect(port.get(bad), JSON.stringify(bad)).rejects.toMatchObject({ code: 'INVALID' });
        await expect(port.head(bad), JSON.stringify(bad)).rejects.toMatchObject({ code: 'INVALID' });
      }
    });

    it('returns a copy of the bytes: mutating them, or the input after put, changes nothing stored', async () => {
      const port = make();
      const i = input(id('j'));
      const original = Array.from(i.bytes);
      await port.put(i, 'put-key-0010');
      i.bytes.fill(0);
      const first = await port.get(id('j'));
      expect(Array.from(first.bytes)).toEqual(original);
      first.bytes.fill(255);
      const second = await port.get(id('j'));
      expect(Array.from(second.bytes)).toEqual(original);
      expect(second.sha256).toBe(sha256Hex(Uint8Array.from(original)));
    });

    it('throws DocumentStoreError, and its text carries no key id', async () => {
      const port = make();
      const e = await port.put(input(id('k'), { keyId: 'key-SECRET-77', bytes: new Uint8Array(0) }), 'put-key-0011').catch((x: unknown) => x);
      expect(e).toBeInstanceOf(DocumentStoreError);
      expect(`${(e as Error).message} ${(e as Error).stack ?? ''}`).not.toContain('key-SECRET-77');
    });
  });
}

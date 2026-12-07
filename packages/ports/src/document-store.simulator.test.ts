import { describe, expect, it, vi } from 'vitest';
import { documentStoreContract } from './document-store.contract.ts';
import { DEFAULT_MAX_DOCUMENT_BYTES, DocumentStoreSimulator, UNAVAILABLE_DOCUMENT_ID } from './document-store.simulator.ts';

const now = () => new Date('2026-12-07T10:00:00Z');
const doc = (c: string) => `doc_${c.repeat(26)}`;
const bytes = new Uint8Array([1, 2, 3]);

documentStoreContract('simulator', () => new DocumentStoreSimulator({ now }));

describe('DocumentStoreSimulator', () => {
  it('defaults maxBytes to 1 MiB and takes an injected cap', async () => {
    expect(new DocumentStoreSimulator({ now }).maxBytes).toBe(1_048_576);
    expect(DEFAULT_MAX_DOCUMENT_BYTES).toBe(1_048_576);
    const small = new DocumentStoreSimulator({ now, maxBytes: 4 });
    expect(small.maxBytes).toBe(4);
    await expect(small.put({ documentId: doc('a'), bytes: new Uint8Array(5), contentType: 'image/jpeg', keyId: 'k1' }, 'key-00001')).rejects.toMatchObject({ code: 'TOO_LARGE' });
  });

  it('stamps storedAt from the injected clock', async () => {
    const sim = new DocumentStoreSimulator({ now });
    expect((await sim.put({ documentId: doc('a'), bytes, contentType: 'image/jpeg', keyId: 'k1' }, 'key-00001')).storedAt).toBe('2026-12-07T10:00:00.000Z');
  });

  it('the fixture id answers PROVIDER_UNAVAILABLE on put and get', async () => {
    const sim = new DocumentStoreSimulator({ now });
    await expect(sim.put({ documentId: UNAVAILABLE_DOCUMENT_ID, bytes, contentType: 'application/pdf', keyId: 'k1' }, 'key-00001')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await expect(sim.get(UNAVAILABLE_DOCUMENT_ID)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(UNAVAILABLE_DOCUMENT_ID).toBe('doc_unavailableunavailableunav');
    expect(sim.size()).toBe(0);
  });

  it('fail() makes the next call of that method throw once, then recovers', async () => {
    const sim = new DocumentStoreSimulator({ now });
    const i = { documentId: doc('b'), bytes, contentType: 'application/pdf' as const, keyId: 'k1' };
    sim.fail('put', 'PROVIDER_UNAVAILABLE');
    await expect(sim.put(i, 'key-00002')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(sim.size()).toBe(0);
    await sim.put(i, 'key-00002');
    sim.fail('get', 'NOT_FOUND');
    await expect(sim.get(doc('b'))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await sim.get(doc('b'))).size).toBe(3);
  });

  it('size() counts documents and clear() empties the store and its keys', async () => {
    const sim = new DocumentStoreSimulator({ now });
    await sim.put({ documentId: doc('c'), bytes, contentType: 'image/png', keyId: 'k1' }, 'key-00003');
    expect(sim.size()).toBe(1);
    sim.clear();
    expect(sim.size()).toBe(0);
    await expect(sim.head(doc('c'))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // The key is free again.
    await sim.put({ documentId: doc('d'), bytes, contentType: 'image/png', keyId: 'k1' }, 'key-00003');
    expect(sim.size()).toBe(1);
  });

  it('writes nothing to the console', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const out = vi.spyOn(process.stdout, 'write');
    const err = vi.spyOn(process.stderr, 'write');
    try {
      const sim = new DocumentStoreSimulator({ now });
      await sim.put({ documentId: doc('e'), bytes, contentType: 'application/pdf', keyId: 'k1' }, 'key-00004');
      await sim.get(doc('e'));
      await sim.head(doc('e'));
      await sim.get(doc('f')).catch(() => undefined);
      await sim.put({ documentId: 'bad', bytes, contentType: 'application/pdf', keyId: 'k1' }, 'key-00005').catch(() => undefined);
      sim.fail('get', 'INVALID');
      await sim.get(doc('e')).catch(() => undefined);
      for (const s of spies) expect(s).not.toHaveBeenCalled();
      expect(out).not.toHaveBeenCalled();
      expect(err).not.toHaveBeenCalled();
    } finally {
      for (const s of spies) s.mockRestore();
      out.mockRestore();
      err.mockRestore();
    }
  });
});

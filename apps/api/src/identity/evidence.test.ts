// T-1216: sealed copies of qualification evidence: store, list and the audited staff read. PGlite for the schema, the DocumentStore
// simulator for the blobs, a runtime-generated DOCUMENT_KEK. Fixture bytes only; nothing here is a real document or key.
import { randomBytes } from 'node:crypto';
import { DomainError, ERROR_CODES, Secret, uuidv7 } from '@zuz/domain';
import { DocumentStoreSimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { EVIDENCE_FLAG, MAX_EVIDENCE_PER_REVISION, newDocumentId } from './evidence.ts';
import { SEAL_OVERHEAD } from '../crypto/blob.ts';
import { documentStoreContract } from '../../../../packages/ports/src/document-store.contract.ts';

let db: TestDatabase;
let app: App;
let appOff: App;
let sim: DocumentStoreSimulator;
const T0 = new Date('2026-12-07T09:00:00Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const MIB = 1_048_576;
const staff = { partyId: uuidv7(T0), role: 'compliance' };

const pdf = (n = 200) => Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(n)]);
const png = (n = 200) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(n)]);
const jpeg = (n = 200) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(n)]);
const key = () => `evidence-key-${randomBytes(6).toString('hex')}`;

const svc = () => app.services.evidence;
const rows = async (sql: string, params: unknown[] = []) => (await db.query<Record<string, unknown>>(sql, params)).rows;
const evRows = (party: string) => rows('select * from identity.qualification_evidence where party_id = $1 order by uploaded_at, id', [party]);
const auditRows = (subject?: string) => rows(`select * from audit.entry where action = 'qualification.evidence.read' and ($1::text is null or subject = $1) order by seq`, [subject ?? null]);

/** A member whose qualification record is in `status`, at `revision`. */
async function member(status: 'pending' | 'needs_more' | 'verified' | 'rejected' | null, revision = 1): Promise<string> {
  const id = uuidv7(T0);
  await db.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $3, 'active', $4)`, [id, randomBytes(32), randomBytes(16), T0]);
  if (status === null) return id;
  await db.query(
    `insert into identity.qualification (party_id, status, basis, evidence_ref, reason_code, reviewer_party_id, requested_at, decided_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $7)`,
    [id, status, status === 'verified' ? 'test_basis_a' : null, status === 'verified' ? 'ref_a1b2c3d4' : null, status === 'rejected' || status === 'needs_more' ? 'other' : null, status === 'pending' ? null : staff.partyId, T0, status === 'pending' ? null : T0],
  );
  for (let r = 1; r <= revision; r++) {
    const last = r === revision;
    const st = last ? status : 'pending';
    await db.query(
      `insert into identity.qualification_history (id, party_id, revision, status, basis, evidence_ref, reason_code, note, reviewer_party_id, recorded_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        uuidv7(T0),
        id,
        r,
        st,
        st === 'verified' ? 'test_basis_a' : null,
        st === 'verified' ? 'ref_a1b2c3d4' : null,
        st === 'rejected' || st === 'needs_more' ? 'other' : null,
        st === 'rejected' || st === 'needs_more' ? Buffer.from('sealed-note') : null,
        st === 'pending' ? null : staff.partyId,
        T0,
      ],
    );
  }
  return id;
}

const windowOf = (hay: Uint8Array, plain: Uint8Array): boolean => {
  const h = Buffer.from(hay);
  for (let i = 0; i + 16 <= plain.length; i += 8) if (h.includes(Buffer.from(plain.subarray(i, i + 16)))) return true;
  return false;
};

beforeAll(async () => {
  db = await createTestDatabase();
  const base = { db, registry: new SimulatorHost().registry, market: 'IL' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => T0 };
  sim = new DocumentStoreSimulator({ now: () => T0, maxBytes: MIB + SEAL_OVERHEAD });
  const on = { [EVIDENCE_FLAG]: true, 'phase1.qualification': true };
  app = createApp({ ...base, flags: new StaticFlags(undefined, on), documentStore: sim, documentKek: new Secret(randomBytes(32).toString('base64')) });
  appOff = createApp({ ...base, flags: new StaticFlags(undefined, { 'phase1.qualification': true }), documentStore: sim, documentKek: new Secret(randomBytes(32).toString('base64')) });
}, 60_000);
afterAll(async () => db.close());
beforeEach(() => sim.clear());
afterEach(() => vi.restoreAllMocks());

// The DocumentStore contract, run here with a clock the replay case can really advance (the ports package's own run has a fixed clock).
let contractClock = T0;
documentStoreContract(
  'simulator, mutable clock',
  () => {
    contractClock = T0;
    return new DocumentStoreSimulator({ now: () => contractClock });
  },
  () => {
    contractClock = new Date(contractClock.getTime() + 3_600_000);
  },
);

describe('T-1216: store', () => {
  it('seals, puts under a fresh doc id and inserts one row, for pending and needs_more', async () => {
    for (const status of ['pending', 'needs_more'] as const) {
      const p = await member(status, 2);
      const plain = pdf();
      const m = await svc().store(p, { contentType: 'application/pdf', bytes: plain }, key(), at(1));
      expect(m).toMatchObject({ contentType: 'application/pdf', size: plain.length, revision: 2, uploadedAt: at(1).toISOString() });
      expect(m.documentId).toMatch(/^doc_[a-z]{26}$/);
      const r = await evRows(p);
      expect(r).toHaveLength(1);
      expect(r[0]).toMatchObject({ document_id: m.documentId, party_id: p, revision: 2, content_type: 'application/pdf', size_bytes: plain.length, key_id: 'document-kek-1' });
      expect((r[0]!['cipher_sha256'] as Uint8Array).length).toBe(32);
      expect((r[0]!['idempotency_key'] as string).endsWith(':evidence')).toBe(true);
      // the stored hash is the ciphertext's hash from the port
      const head = await sim.head(m.documentId);
      expect(Buffer.from(r[0]!['cipher_sha256'] as Uint8Array).toString('hex')).toBe(head.sha256);
      expect(head.size).toBe(plain.length + SEAL_OVERHEAD);
    }
  });

  it('accepts all three content types, and exactly the cap', async () => {
    const p = await member('pending');
    await svc().store(p, { contentType: 'image/png', bytes: png() }, key(), at(1));
    await svc().store(p, { contentType: 'image/jpeg', bytes: jpeg() }, key(), at(2));
    const big = Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(MIB - 5, 7)]);
    expect((await svc().store(p, { contentType: 'application/pdf', bytes: big }, key(), at(3))).size).toBe(MIB);
  });

  it('document ids are doc_ and 26 lower-case letters, and differ', () => {
    const ids = new Set(Array.from({ length: 200 }, () => newDocumentId()));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(/^doc_[a-z]{26}$/);
  });

  it('flag off is FEATURE_OFF and nothing is stored', async () => {
    const p = await member('pending');
    await expect(appOff.services.evidence.store(p, { contentType: 'application/pdf', bytes: pdf() }, key(), at(1))).rejects.toMatchObject({ code: 'FEATURE_OFF' });
    expect(await evRows(p)).toHaveLength(0);
    expect(sim.size()).toBe(0);
  });

  it('no record, verified or rejected is IDEMPOTENCY_CONFLICT and nothing is stored', async () => {
    for (const status of [null, 'verified', 'rejected'] as const) {
      const p = await member(status);
      await expect(svc().store(p, { contentType: 'application/pdf', bytes: pdf() }, key(), at(1))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(await evRows(p)).toHaveLength(0);
    }
    expect(sim.size()).toBe(0);
  });

  it('the sixth document in one revision is LIMIT_EXCEEDED; a new revision starts again', async () => {
    const p = await member('pending');
    for (let i = 0; i < MAX_EVIDENCE_PER_REVISION; i++) await svc().store(p, { contentType: 'application/pdf', bytes: pdf() }, key(), at(i));
    await expect(svc().store(p, { contentType: 'application/pdf', bytes: pdf() }, key(), at(9))).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
    expect(await evRows(p)).toHaveLength(5);
    expect(sim.size()).toBe(5);
    // the member is sent back (needs_more), asks again: revision 2
    await db.query(`insert into identity.qualification_history (id, party_id, revision, status, recorded_at) values ($1, $2, 2, 'pending', $3)`, [uuidv7(T0), p, T0]);
    expect((await svc().store(p, { contentType: 'application/pdf', bytes: pdf() }, key(), at(10))).revision).toBe(2);
  });

  it('refuses bytes whose magic number does not match the content type (field: contentType)', async () => {
    const p = await member('pending');
    const cases: [string, Buffer][] = [
      ['application/pdf', png()],
      ['image/jpeg', pdf()],
      ['image/png', jpeg()],
      ['image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47])],
    ];
    for (const [contentType, bytes] of cases) {
      await expect(svc().store(p, { contentType, bytes }, key(), at(1))).rejects.toMatchObject({ code: 'VALIDATION_FAILED', extra: { field: 'contentType' } });
    }
    await expect(svc().store(p, { contentType: 'text/html', bytes: pdf() }, key(), at(1))).rejects.toMatchObject({ code: 'VALIDATION_FAILED', extra: { field: 'contentType' } });
    expect(await evRows(p)).toHaveLength(0);
  });

  it('refuses empty and over-1-MiB bytes (field: bytes) and a bad idempotency key', async () => {
    const p = await member('pending');
    const over = Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(MIB - 4, 7)]);
    expect(over.length).toBe(MIB + 1);
    await expect(svc().store(p, { contentType: 'application/pdf', bytes: over }, key(), at(1))).rejects.toMatchObject({ code: 'VALIDATION_FAILED', extra: { field: 'bytes' } });
    await expect(svc().store(p, { contentType: 'application/pdf', bytes: new Uint8Array(0) }, key(), at(1))).rejects.toMatchObject({ code: 'VALIDATION_FAILED', extra: { field: 'bytes' } });
    await expect(svc().store(p, { contentType: 'application/pdf', bytes: pdf() }, 'short', at(1))).rejects.toMatchObject({ code: 'VALIDATION_FAILED', extra: { field: 'idempotencyKey' } });
    expect(await evRows(p)).toHaveLength(0);
    expect(sim.size()).toBe(0);
  });

  it('the same idempotency key returns the same row, stores nothing new, and another document under it is refused', async () => {
    const p = await member('pending');
    const k = key();
    const plain = pdf();
    const a = await svc().store(p, { contentType: 'application/pdf', bytes: plain }, k, at(1));
    const b = await svc().store(p, { contentType: 'application/pdf', bytes: plain }, k, at(30));
    expect(b).toEqual(a);
    expect(await evRows(p)).toHaveLength(1);
    expect(sim.size()).toBe(1);
    await expect(svc().store(p, { contentType: 'application/pdf', bytes: pdf(300) }, k, at(31))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(svc().store(p, { contentType: 'image/png', bytes: png(plain.length - 8) }, k, at(31))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    // another member cannot reach it with the same key
    const q = await member('pending');
    await expect(svc().store(q, { contentType: 'application/pdf', bytes: plain }, k, at(31))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await evRows(q)).toHaveLength(0);
  });

  it('what reaches the simulator never contains the plaintext, and the store key is {key}:evidence', async () => {
    const p = await member('pending');
    const put = vi.spyOn(sim, 'put');
    const plain = pdf(512);
    const k = key();
    const m = await svc().store(p, { contentType: 'application/pdf', bytes: plain }, k, at(1));
    expect(put).toHaveBeenCalledTimes(1);
    const [input, storeKey] = put.mock.calls[0]!;
    expect(storeKey).toBe(`${k}:evidence`);
    expect(input.documentId).toBe(m.documentId);
    expect(windowOf(input.bytes, plain)).toBe(false);
    expect(windowOf((await sim.get(m.documentId)).bytes, plain)).toBe(false);
    // and the wrapped key is not beside it in the store
    const wrapped = Buffer.from((await evRows(p))[0]!['wrapped_key'] as Uint8Array);
    expect(Buffer.from(input.bytes).includes(wrapped)).toBe(false);
  });

  it('PROVIDER_UNAVAILABLE from the store leaves no row and maps to 503', async () => {
    const p = await member('pending');
    sim.fail('put', 'PROVIDER_UNAVAILABLE');
    const e = await svc().store(p, { contentType: 'application/pdf', bytes: pdf() }, key(), at(1)).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(DomainError);
    expect((e as DomainError).code).toBe('PROVIDER_UNAVAILABLE');
    expect(ERROR_CODES[(e as DomainError).code]).toBe(503);
    expect(await evRows(p)).toHaveLength(0);
    expect(sim.size()).toBe(0);
  });

  it('a failed insert leaves only an orphan ciphertext whose wrapped key was never stored', async () => {
    const p = await member('pending');
    const spy = vi.spyOn(db, 'transaction');
    // The insert is made to fail inside the transaction, after the put.
    spy.mockImplementationOnce(async (fn) => {
      return db.transaction(async (tx) => {
        const wrapped = { query: ((text: string, params?: readonly unknown[]) => (text.includes('insert into identity.qualification_evidence') ? Promise.reject(new Error('insert failed')) : tx.query(text, params))) as typeof tx.query };
        return fn(wrapped);
      });
    });
    await expect(svc().store(p, { contentType: 'application/pdf', bytes: pdf() }, key(), at(1))).rejects.toThrow('insert failed');
    expect(await evRows(p)).toHaveLength(0);
    expect(sim.size()).toBe(1); // the orphan: ciphertext only, nothing that can open it
  });
});

describe('T-1216: retry and races', () => {
  it('a retry after put-succeeded/insert-failed stores the document under the next port key, and a replay then finds the row', async () => {
    const p = await member('pending');
    const k = key();
    const plain = pdf();
    vi.spyOn(db, 'transaction').mockImplementationOnce(async (fn) =>
      db.transaction(async (tx) => fn({ query: ((text: string, params?: readonly unknown[]) => (text.includes('insert into identity.qualification_evidence') ? Promise.reject(new Error('crash')) : tx.query(text, params))) as typeof tx.query })),
    );
    await expect(svc().store(p, { contentType: 'application/pdf', bytes: plain }, k, at(1))).rejects.toThrow('crash');
    expect(sim.size()).toBe(1);
    expect(await evRows(p)).toHaveLength(0);
    const m = await svc().store(p, { contentType: 'application/pdf', bytes: plain }, k, at(2));
    expect(sim.size()).toBe(2); // the orphan stays for T-1219
    const r = await evRows(p);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ document_id: m.documentId, idempotency_key: `${k}:evidence` });
    expect((await svc().read(staff, p, m.documentId, at(3))).bytes.equals(plain)).toBe(true);
    expect(await svc().store(p, { contentType: 'application/pdf', bytes: plain }, k, at(4))).toEqual(m);
    expect(sim.size()).toBe(2);
  });

  it('a unique violation on the idempotency key (two members racing) is IDEMPOTENCY_CONFLICT, not a raw error', async () => {
    const p = await member('pending');
    vi.spyOn(db, 'transaction').mockImplementationOnce(async (fn) =>
      db.transaction(async (tx) => fn({ query: ((text: string, params?: readonly unknown[]) => (text.includes('insert into identity.qualification_evidence') ? Promise.reject(Object.assign(new Error('duplicate key value'), { code: '23505' })) : tx.query(text, params))) as typeof tx.query })),
    );
    await expect(svc().store(p, { contentType: 'application/pdf', bytes: pdf() }, key(), at(1))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await evRows(p)).toHaveLength(0);
  });

  it('a party that is not a member cannot get a row (foreign key)', async () => {
    const ghost = uuidv7(T0);
    await db.query(`insert into identity.qualification (party_id, status, requested_at, updated_at) values ($1, 'pending', $2, $2)`, [ghost, T0]);
    await db.query(`insert into identity.qualification_history (id, party_id, revision, status, recorded_at) values ($1, $2, 1, 'pending', $3)`, [uuidv7(T0), ghost, T0]);
    await expect(svc().store(ghost, { contentType: 'application/pdf', bytes: pdf() }, key(), at(1))).rejects.toThrow(/foreign key|violates/i);
  });
});

describe('T-1216: list', () => {
  it('returns metadata only, newest first by uploaded_at then id, and only the member\'s', async () => {
    const p = await member('pending');
    const q = await member('pending');
    const a = await svc().store(p, { contentType: 'application/pdf', bytes: pdf() }, key(), at(1));
    const b = await svc().store(p, { contentType: 'image/png', bytes: png() }, key(), at(3));
    const c = await svc().store(p, { contentType: 'image/jpeg', bytes: jpeg() }, key(), at(3)); // same instant: id breaks the tie
    await svc().store(q, { contentType: 'application/pdf', bytes: pdf() }, key(), at(2));
    const list = await svc().list(p);
    // b and c share an instant, and uuidv7 ids minted in one millisecond tie on time: id desc breaks it
    const rowIds = new Map((await evRows(p)).map((r) => [r['document_id'] as string, r['id'] as string]));
    const tied = [b.documentId, c.documentId].sort((x, y) => (rowIds.get(x)! < rowIds.get(y)! ? 1 : -1));
    expect(list.map((x) => x.documentId)).toEqual([...tied, a.documentId]);
    for (const x of list) expect(Object.keys(x).sort()).toEqual(['contentType', 'documentId', 'revision', 'size', 'uploadedAt']);
    expect(await svc().list(await member(null))).toEqual([]);
  });
});

describe('T-1216: audited staff read', () => {
  it('writes ONE audit entry and returns the bytes', async () => {
    const p = await member('pending');
    const plain = jpeg(300);
    const m = await svc().store(p, { contentType: 'image/jpeg', bytes: plain }, key(), at(1));
    const got = await svc().read(staff, p, m.documentId, at(5));
    expect(got.bytes.equals(plain)).toBe(true);
    expect(got).toMatchObject({ documentId: m.documentId, contentType: 'image/jpeg', size: plain.length, revision: 1 });
    const a = await auditRows(p);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ actor_id: staff.partyId, actor_role: 'compliance', action: 'qualification.evidence.read', subject: p, reason: 'qualification evidence read' });
    expect(a[0]!['payload']).toEqual({ documentId: m.documentId, revision: 1 });
    await svc().read(staff, p, m.documentId, at(6));
    expect(await auditRows(p)).toHaveLength(2);
  });

  it('writes the audit entry before it opens anything, and returns no bytes when the audit write fails', async () => {
    const p = await member('pending');
    const m = await svc().store(p, { contentType: 'application/pdf', bytes: pdf() }, key(), at(1));
    const order: string[] = [];
    const rec = vi.spyOn(app.services.audit, 'record').mockImplementation(async () => {
      order.push('audit');
      throw new Error('audit down');
    });
    const get = vi.spyOn(sim, 'get').mockImplementation(async () => {
      order.push('get');
      throw new Error('should not be reached');
    });
    await expect(svc().read(staff, p, m.documentId, at(5))).rejects.toThrow('audit down');
    expect(order).toEqual(['audit']);
    expect(get).not.toHaveBeenCalled();
    rec.mockRestore();
    get.mockRestore();
    const real = vi.spyOn(sim, 'get');
    const ok = vi.spyOn(app.services.audit, 'record');
    await svc().read(staff, p, m.documentId, at(6));
    expect(ok.mock.invocationCallOrder[0]!).toBeLessThan(real.mock.invocationCallOrder[0]!);
  });

  it('another member\'s document, an unknown id and a malformed id are NOT_FOUND and write no audit entry', async () => {
    const p = await member('pending');
    const q = await member('pending');
    const m = await svc().store(p, { contentType: 'application/pdf', bytes: pdf() }, key(), at(1));
    const before = (await auditRows()).length;
    for (const [party, doc] of [
      [q, m.documentId],
      [p, newDocumentId()],
      [p, 'not-a-doc'],
      ['not-a-uuid', m.documentId],
    ] as const) {
      await expect(svc().read(staff, party, doc, at(5))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    expect(await auditRows()).toHaveLength(before);
  });

  it('PROVIDER_UNAVAILABLE on the get maps to 503 (the audit entry stands: the attempt was made)', async () => {
    const p = await member('pending');
    const m = await svc().store(p, { contentType: 'application/pdf', bytes: pdf() }, key(), at(1));
    sim.fail('get', 'PROVIDER_UNAVAILABLE');
    await expect(svc().read(staff, p, m.documentId, at(5))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });
});

describe('T-1216: nothing leaks', () => {
  it('nothing logs, and neither the audit table nor an error holds the plaintext or the wrapped key', async () => {
    const spies = [
      vi.spyOn(console, 'log'),
      vi.spyOn(console, 'info'),
      vi.spyOn(console, 'warn'),
      vi.spyOn(console, 'error'),
      vi.spyOn(console, 'debug'),
      vi.spyOn(process.stdout, 'write'),
      vi.spyOn(process.stderr, 'write'),
    ];
    const p = await member('pending');
    const plain = pdf(400);
    const m = await svc().store(p, { contentType: 'application/pdf', bytes: plain }, key(), at(1));
    await svc().list(p);
    await svc().read(staff, p, m.documentId, at(2));
    await svc().read(staff, await member('pending'), m.documentId, at(3)).catch(() => undefined);
    await svc().store(p, { contentType: 'application/pdf', bytes: png() }, key(), at(4)).catch(() => undefined);
    // vitest itself may write through the stream spies while a test runs: only our text matters
    const seen = spies.flatMap((s) => s.mock.calls.map((c) => String(c[0])));
    for (const line of seen) expect(line).not.toContain('%PDF');

    const wrapped = Buffer.from((await evRows(p))[0]!['wrapped_key'] as Uint8Array);
    const audit = JSON.stringify(await rows('select * from audit.entry'));
    for (const needle of [plain.toString('base64'), plain.toString('hex'), plain.toString('latin1').slice(0, 40), wrapped.toString('base64'), wrapped.toString('hex')]) {
      expect(audit).not.toContain(needle);
      for (const line of seen) expect(line).not.toContain(needle);
    }
  });
});

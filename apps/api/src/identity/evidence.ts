// Sealed copies of qualification evidence (T-1216, owner decision O5 of 2026-12-07, REQ-ADM-001). A member with a qualification record
// that is `pending` or `needs_more` uploads a document; it is sealed (blob.ts: a fresh data key per document, wrapped under DOCUMENT_KEK),
// the CIPHERTEXT goes through the DocumentStore port under a fresh `documentId`, and one insert-only row says where it is and how to open it.
// Behind `phase1.qualificationEvidence`. HTTP, the staff role check and the link to a decision are T-1217 and T-1218; deletion and retention
// are T-1219 (BLOCKED). The service takes an already-checked staff principal.
//
// Order is put first, insert second: a failed insert leaves only an orphan ciphertext whose wrapped key was never stored, so it can never be
// opened (noted for T-1219's sweep); a retry of the same key moves to a new port key. The store key is `{key}:evidence`. `read` writes ONE audit entry (ids only: no bytes, no hash) and only then
// opens and returns the bytes; if the audit write fails no bytes are returned. Nothing here logs.
import { randomBytes } from 'node:crypto';
import { DomainError, uuidv7 } from '@zuz/domain';
import { DOCUMENT_CONTENT_TYPES, DOCUMENT_ID_PATTERN, DocumentStoreError, type DocumentContentType, type DocumentStorePort, type StoredDocument } from '@zuz/ports';
import type { AuditService } from '../audit/service.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import { SEAL_OVERHEAD, type BlobSealer, type SealedBlob } from '../crypto/blob.ts';
import type { Database, SqlClient } from '../db.ts';
import { iso } from '../dates.ts';

export const EVIDENCE_FLAG = 'phase1.qualificationEvidence';
/** ASSUMED cap (T-1216): documents per qualification revision. */
export const MAX_EVIDENCE_PER_REVISION = 5;
/** How many port keys one upload tries before giving up (see the put loop). */
const MAX_PUT_ATTEMPTS = 5;
export const MAX_EVIDENCE_BYTES = 1_048_576;
export const EVIDENCE_READ_ACTION = 'qualification.evidence.read';

const MAGIC: Record<DocumentContentType, readonly number[]> = {
  'application/pdf': [0x25, 0x50, 0x44, 0x46, 0x2d], // %PDF-
  'image/jpeg': [0xff, 0xd8, 0xff],
  'image/png': [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
};
const KEY_LENGTH = /^.{8,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const bad = (field: string, message: string): DomainError => new DomainError('VALIDATION_FAILED', message, { field });

/** `doc_` plus 26 random lower-case letters (about 122 bits, no digits). Rejection sampling keeps every letter equally likely. */
export function newDocumentId(): string {
  let out = '';
  while (out.length < 26) {
    for (const b of randomBytes(32)) {
      if (b < 234 && out.length < 26) out += String.fromCharCode(97 + (b % 26));
    }
  }
  return `doc_${out}`;
}

export interface EvidenceMeta {
  documentId: string;
  contentType: DocumentContentType;
  size: number;
  revision: number;
  uploadedAt: string;
}

export interface EvidenceRead extends EvidenceMeta {
  bytes: Buffer;
}

/** An already-checked staff principal (the role check lives in T-1217's handler). */
export interface EvidenceStaff {
  partyId: string;
  role: string;
}

export interface EvidenceDeps {
  db: Database;
  flags: FeatureFlags;
  audit: AuditService;
  documents: DocumentStorePort;
  sealer: BlobSealer;
}

interface Row {
  document_id: string;
  party_id: string;
  revision: number;
  content_type: DocumentContentType;
  size_bytes: number;
  uploaded_at: string | Date;
}

const COLS = 'document_id, party_id, revision, content_type, size_bytes, uploaded_at';
const meta = (r: Row): EvidenceMeta => ({ documentId: r.document_id, contentType: r.content_type, size: r.size_bytes, revision: r.revision, uploadedAt: iso(r.uploaded_at) });

export class QualificationEvidenceService {
  private readonly d: EvidenceDeps;
  constructor(deps: EvidenceDeps) {
    this.d = deps;
  }

  /** The largest plaintext that seals to something the port accepts, and never over the table's own limit. */
  get maxBytes(): number {
    return Math.min(MAX_EVIDENCE_BYTES, this.d.documents.maxBytes - SEAL_OVERHEAD);
  }

  async assertOn(partyId: string): Promise<void> {
    if (!(await this.d.flags.isOn(EVIDENCE_FLAG, { partyId }))) throw new DomainError('FEATURE_OFF', 'Evidence copies are not available yet');
  }

  private async lock(tx: SqlClient, partyId: string): Promise<void> {
    // The same per-member lock the qualification service takes, so a decision and an upload cannot interleave.
    const l = await tx.query<{ level: string }>(`select current_setting('transaction_isolation') as level from (select pg_advisory_xact_lock(hashtextextended('qualification:' || $1::text, 0))) l`, [partyId]);
    if (l.rows[0]?.level !== 'read committed') throw new Error('qualification writes need READ COMMITTED');
  }

  private validate(input: { contentType: string; bytes: Uint8Array }): void {
    const { contentType, bytes } = input;
    if (typeof contentType !== 'string' || !(DOCUMENT_CONTENT_TYPES as readonly string[]).includes(contentType)) throw bad('contentType', 'contentType must be application/pdf, image/jpeg or image/png');
    if (!(bytes instanceof Uint8Array) || bytes.length === 0) throw bad('bytes', 'the document is empty');
    if (bytes.length > this.maxBytes) throw bad('bytes', `the document is over ${this.maxBytes} bytes`);
    const magic = MAGIC[contentType as DocumentContentType];
    if (!magic.every((b, i) => bytes[i] === b)) throw bad('contentType', 'the file does not match its contentType');
  }

  /**
   * Seals and stores one document for the member. Order of checks: flag, key and input, then (under the member's lock) a replay of the same key,
   * the record state (`pending` or `needs_more`, else IDEMPOTENCY_CONFLICT) and the per-revision cap. The same key returns the same row.
   */
  async store(partyId: string, input: { contentType: string; bytes: Uint8Array }, key: string, now: Date): Promise<EvidenceMeta> {
    await this.assertOn(partyId);
    if (typeof key !== 'string' || !KEY_LENGTH.test(key)) throw bad('idempotencyKey', 'the idempotency key must be 8 to 128 characters');
    this.validate(input);
    const storeKey = `${key}:evidence`;
    return this.d.db.transaction(async (tx) => {
      await this.lock(tx, partyId);
      const prior = await tx.query<Row>(`select ${COLS} from identity.qualification_evidence where idempotency_key = $1`, [storeKey]);
      const seen = prior.rows[0];
      if (seen) {
        // Match on member, content type and size only: different bytes of the same size under one key return the original row, because this
        // table deliberately stores no hash of the plaintext (it would be a linkable fingerprint of an ID image).
        if (seen.party_id !== partyId || seen.content_type !== input.contentType || seen.size_bytes !== input.bytes.length) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This idempotency key was used for another document');
        return meta(seen);
      }
      const q = await tx.query<{ status: string }>('select status from identity.qualification where party_id = $1', [partyId]);
      const status = q.rows[0]?.status;
      if (status !== 'pending' && status !== 'needs_more') throw new DomainError('IDEMPOTENCY_CONFLICT', 'Evidence can be added only while a qualification review is open');
      const rev = await tx.query<{ revision: number }>('select coalesce(max(revision), 0)::int as revision from identity.qualification_history where party_id = $1', [partyId]);
      const revision = rev.rows[0]!.revision;
      const used = await tx.query<{ n: number }>('select count(*)::int as n from identity.qualification_evidence where party_id = $1 and revision = $2', [partyId, revision]);
      if (used.rows[0]!.n >= MAX_EVIDENCE_PER_REVISION) throw new DomainError('LIMIT_EXCEEDED', `At most ${MAX_EVIDENCE_PER_REVISION} documents for one review`);

      // The port refuses to re-use a key for another document and never deletes. If an earlier attempt put its ciphertext and then failed to
      // insert its row (a crash between the two), that key is taken by an orphan whose wrapped key was never stored, so it can never be opened
      // or matched against this upload. A retry therefore moves on to the next attempt key (`{key}:evidence:1`, ...) with a fresh document id;
      // the orphans are for T-1219's sweep. The row's own `idempotency_key` stays `{key}:evidence`, so a later replay finds this row first.
      let documentId = '';
      let sealed: SealedBlob | undefined;
      let stored: StoredDocument | undefined;
      for (let attempt = 0; attempt < MAX_PUT_ATTEMPTS && stored === undefined; attempt++) {
        documentId = newDocumentId();
        sealed = this.d.sealer.sealBlob(input.bytes, { documentId });
        try {
          stored = await this.d.documents.put({ documentId, bytes: sealed.ciphertext, contentType: input.contentType as DocumentContentType, keyId: sealed.keyId }, attempt === 0 ? storeKey : `${storeKey}:${attempt}`);
        } catch (e) {
          if (e instanceof DocumentStoreError && e.code === 'CONFLICT' && attempt + 1 < MAX_PUT_ATTEMPTS) continue;
          throw mapStoreError(e);
        }
      }
      if (stored === undefined || sealed === undefined) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This idempotency key was used for another document');
      const id = uuidv7(now);
      try {
        await tx.query(
          `insert into identity.qualification_evidence (id, document_id, party_id, revision, content_type, size_bytes, cipher_sha256, wrapped_key, key_id, uploaded_at, idempotency_key)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [id, documentId, partyId, revision, input.contentType, input.bytes.length, Buffer.from(stored.sha256, 'hex'), sealed.wrappedKey, sealed.keyId, now, storeKey],
        );
      } catch (e) {
        // Two members racing on one key: the loser's insert meets the unique index (the replay read above could not see the winner yet).
        if ((e as { code?: unknown }).code === '23505') throw new DomainError('IDEMPOTENCY_CONFLICT', 'This idempotency key was used for another document');
        throw e;
      }
      return { documentId, contentType: input.contentType as DocumentContentType, size: input.bytes.length, revision, uploadedAt: now.toISOString() };
    });
  }

  /** Metadata only, newest first. Nothing that opens a document is selected. */
  async list(partyId: string): Promise<EvidenceMeta[]> {
    const r = await this.d.db.query<Row>(`select ${COLS} from identity.qualification_evidence where party_id = $1 order by uploaded_at desc, id desc`, [partyId]);
    return r.rows.map(meta);
  }

  /**
   * A staff read (REQ-ADM-001, TST-ADM-001): one audit entry first, and only then are the bytes opened and returned. Another member's document, or an
   * unknown one, is NOT_FOUND and writes no entry. The entry carries ids only: no bytes, no hash.
   */
  async read(staff: EvidenceStaff, partyId: string, documentId: string, now: Date): Promise<EvidenceRead> {
    if (!UUID.test(partyId) || !DOCUMENT_ID_PATTERN.test(documentId)) throw new DomainError('NOT_FOUND', 'No such document');
    const r = await this.d.db.query<Row & { wrapped_key: Uint8Array }>(`select ${COLS}, wrapped_key from identity.qualification_evidence where document_id = $1 and party_id = $2`, [documentId, partyId]);
    const row = r.rows[0];
    if (!row) throw new DomainError('NOT_FOUND', 'No such document');
    await this.d.audit.record({ actorId: staff.partyId, actorRole: staff.role, action: EVIDENCE_READ_ACTION, subject: partyId, reason: 'qualification evidence read', payload: { documentId, revision: row.revision } }, now);
    let got;
    try {
      got = await this.d.documents.get(documentId);
    } catch (e) {
      throw mapStoreError(e);
    }
    const bytes = this.d.sealer.openBlob({ ciphertext: got.bytes, wrappedKey: row.wrapped_key }, { documentId });
    return { ...meta(row), bytes };
  }
}

/** Port errors by code; the messages are fixed and carry no bytes or key ids. */
function mapStoreError(e: unknown): Error {
  if (e instanceof DocumentStoreError) {
    if (e.code === 'PROVIDER_UNAVAILABLE') return new DomainError('PROVIDER_UNAVAILABLE', 'The document store is unavailable');
    if (e.code === 'CONFLICT') return new DomainError('IDEMPOTENCY_CONFLICT', 'This idempotency key was used for another document');
    return new Error(`The document store refused the copy (${e.code})`);
  }
  return e instanceof Error ? e : new Error('The document store failed');
}

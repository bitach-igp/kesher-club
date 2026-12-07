// Stateful DocumentStore simulator (T-1215). Deterministic fixtures:
//   documentId "doc_unavailableunavailableunav" -> PROVIDER_UNAVAILABLE on put and get
//   fail('get' | 'put', code) -> the next call of that method throws that code (control panel)
//   size() / clear() for the simulator panel. Never writes to the console.

import { createHash } from 'node:crypto';
import {
  DOCUMENT_CONTENT_TYPES,
  DOCUMENT_ID_PATTERN,
  DocumentStoreError,
  type DocumentStoreErrorCode,
  type DocumentStorePort,
  type PutDocumentInput,
  type StoredDocument,
  type StoredDocumentWithBytes,
} from './document-store.ts';

export const UNAVAILABLE_DOCUMENT_ID = 'doc_unavailableunavailableunav';
export const DEFAULT_MAX_DOCUMENT_BYTES = 1_048_576;

interface Entry {
  meta: StoredDocument;
  bytes: Uint8Array;
}

export class DocumentStoreSimulator implements DocumentStorePort {
  readonly maxBytes: number;
  private readonly now: () => Date;
  private readonly docs = new Map<string, Entry>();
  private readonly keys = new Map<string, string>(); // idempotency key -> documentId
  private readonly nextFailure = new Map<'get' | 'put', DocumentStoreErrorCode>();

  constructor(opts: { now?: () => Date; maxBytes?: number } = {}) {
    this.now = opts.now ?? (() => new Date('2026-12-07T00:00:00Z'));
    this.maxBytes = opts.maxBytes ?? DEFAULT_MAX_DOCUMENT_BYTES;
  }

  async put(input: PutDocumentInput, idempotencyKey: string): Promise<StoredDocument> {
    this.checkId(input.documentId);
    if (!(input.bytes instanceof Uint8Array) || input.bytes.length === 0) throw new DocumentStoreError('INVALID', 'Empty document');
    if (input.bytes.length > this.maxBytes) throw new DocumentStoreError('TOO_LARGE', `Document over ${this.maxBytes} bytes`);
    if (!DOCUMENT_CONTENT_TYPES.includes(input.contentType)) throw new DocumentStoreError('INVALID', 'Unsupported content type');
    if (typeof input.keyId !== 'string' || input.keyId.length === 0) throw new DocumentStoreError('INVALID', 'Missing key id');
    if (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0) throw new DocumentStoreError('INVALID', 'Missing idempotency key');
    this.consumeFailure('put');
    if (input.documentId === UNAVAILABLE_DOCUMENT_ID) throw new DocumentStoreError('PROVIDER_UNAVAILABLE', 'Simulated outage');

    const sha256 = createHash('sha256').update(input.bytes).digest('hex');
    const keyed = this.keys.get(idempotencyKey);
    if (keyed !== undefined) {
      const prior = this.docs.get(keyed);
      const same =
        prior !== undefined &&
        keyed === input.documentId &&
        prior.meta.sha256 === sha256 &&
        prior.meta.contentType === input.contentType &&
        prior.meta.keyId === input.keyId;
      if (!same) throw new DocumentStoreError('CONFLICT', 'Idempotency key reused with another document');
      return { ...prior.meta };
    }
    if (this.docs.has(input.documentId)) throw new DocumentStoreError('CONFLICT', 'Document id already stored under another key');

    const meta: StoredDocument = {
      documentId: input.documentId,
      contentType: input.contentType,
      keyId: input.keyId,
      size: input.bytes.length,
      sha256,
      storedAt: this.now().toISOString(),
    };
    this.docs.set(input.documentId, { meta, bytes: new Uint8Array(input.bytes) });
    this.keys.set(idempotencyKey, input.documentId);
    return { ...meta };
  }

  async get(documentId: string): Promise<StoredDocumentWithBytes> {
    this.checkId(documentId);
    this.consumeFailure('get');
    if (documentId === UNAVAILABLE_DOCUMENT_ID) throw new DocumentStoreError('PROVIDER_UNAVAILABLE', 'Simulated outage');
    const e = this.docs.get(documentId);
    if (!e) throw new DocumentStoreError('NOT_FOUND', 'No such document');
    return { ...e.meta, bytes: new Uint8Array(e.bytes) };
  }

  async head(documentId: string): Promise<StoredDocument> {
    this.checkId(documentId);
    const e = this.docs.get(documentId);
    if (!e) throw new DocumentStoreError('NOT_FOUND', 'No such document');
    return { ...e.meta };
  }

  /** Control-panel hooks. */
  fail(method: 'get' | 'put', code: DocumentStoreErrorCode): void {
    this.nextFailure.set(method, code);
  }

  size(): number {
    return this.docs.size;
  }

  clear(): void {
    this.docs.clear();
    this.keys.clear();
    this.nextFailure.clear();
  }

  private checkId(documentId: string): void {
    if (typeof documentId !== 'string' || !DOCUMENT_ID_PATTERN.test(documentId)) throw new DocumentStoreError('INVALID', 'Malformed document id');
  }

  private consumeFailure(method: 'get' | 'put'): void {
    const code = this.nextFailure.get(method);
    if (code) {
      this.nextFailure.delete(method);
      throw new DocumentStoreError(code, 'Simulated failure');
    }
  }
}

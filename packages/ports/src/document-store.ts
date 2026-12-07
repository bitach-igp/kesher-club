// DocumentStorePort (T-1215; owner decision O5 of 2026-12-07: keep copies of onboarding evidence documents).
// Stores OPAQUE, already-sealed bytes: the caller encrypts (T-1216), the port never sees plaintext, never hashes
// it and records only the `keyId` it is told. The document id is ours, chosen by the caller, so no vendor id is
// returned or stored and nothing goes to ops.external_ref. There is deliberately no `delete`: the deletion rule is
// the retention policy (T-1219), and the port gains it there, not before. Where the copies live is T-1219 too.

export const DOCUMENT_CONTENT_TYPES = ['application/pdf', 'image/jpeg', 'image/png'] as const;
export type DocumentContentType = (typeof DOCUMENT_CONTENT_TYPES)[number];

/** `doc_` plus 26 lowercase letters. Chosen by the caller. */
export const DOCUMENT_ID_PATTERN = /^doc_[a-z]{26}$/;

export interface PutDocumentInput {
  documentId: string;
  /** Sealed bytes (ciphertext). Non-empty and at most the port's `maxBytes`. */
  bytes: Uint8Array;
  contentType: DocumentContentType;
  /** Which key sealed the bytes; recorded as told, never interpreted. */
  keyId: string;
}

export interface StoredDocument {
  documentId: string;
  contentType: DocumentContentType;
  keyId: string;
  size: number;
  /** Lowercase hex SHA-256 of the bytes as given (the ciphertext). */
  sha256: string;
  /** ISO instant. */
  storedAt: string;
}

export type StoredDocumentWithBytes = StoredDocument & { bytes: Uint8Array };

export interface DocumentStorePort {
  /** The largest `bytes.length` `put` accepts. */
  readonly maxBytes: number;
  /** Idempotent by key: the same key with the same input returns the same document and stores nothing new. */
  put(input: PutDocumentInput, idempotencyKey: string): Promise<StoredDocument>;
  /** The bytes returned are a copy: mutating them changes nothing stored. */
  get(documentId: string): Promise<StoredDocumentWithBytes>;
  /** Metadata without the bytes. */
  head(documentId: string): Promise<StoredDocument>;
}

export type DocumentStoreErrorCode = 'NOT_FOUND' | 'CONFLICT' | 'INVALID' | 'TOO_LARGE' | 'PROVIDER_UNAVAILABLE';

/** Messages never carry bytes, key ids or content: only the code and a fixed reason. */
export class DocumentStoreError extends Error {
  readonly code: DocumentStoreErrorCode;
  constructor(code: DocumentStoreErrorCode, msg: string) {
    super(msg);
    this.code = code;
    this.name = 'DocumentStoreError';
  }
}

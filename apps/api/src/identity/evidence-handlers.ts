// HTTP for sealed qualification evidence copies (T-1217, owner decision O5, REQ-ADM-001), dark behind `phase1.qualificationEvidence`.
// Three operations: the member's upload, and a compliance-staff list (metadata only) and read (one audit entry, then the bytes in a base64
// envelope, because the server always JSON-encodes). There is NO member read-back route. Every operation checks the flag first after the
// token and role, so a flag that is off answers FEATURE_OFF (404) before the body, the idempotency key or any record is looked at.
// The member's document is binary but travels as base64 text inside JSON; the bytes are never echoed and never logged.
import { DomainError } from '@zuz/domain';
import { DOCUMENT_ID_PATTERN } from '@zuz/ports';
import type { Database } from '../db.ts';
import { COMPLIANCE_ROLE } from '../admin/qualification.ts';
import { requireStaff } from '../admin/staff-token.ts';
import { created, ok, requireIdempotencyKey, requirePrincipal, route, type Handler, type HttpRequest } from '../http.ts';
import { MAX_EVIDENCE_BYTES, type QualificationEvidenceService } from './evidence.ts';

/** 4 x ceil(1048576 / 3): the longest base64 text a 1 MiB document makes. Matches the contract's `maxLength`. */
export const MAX_EVIDENCE_BASE64 = 4 * Math.ceil(MAX_EVIDENCE_BYTES / 3);
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NO_STORE = { 'cache-control': 'no-store' } as const;

const bad = (field: string, message: string): DomainError => new DomainError('VALIDATION_FAILED', message, { field });

/** Strict standard base64 with padding; anything else is 422 `field: base64`. Never echoes the input. */
function decodeBase64(v: unknown): Buffer {
  if (typeof v !== 'string' || v.length === 0 || v.length > MAX_EVIDENCE_BASE64 || !BASE64.test(v)) throw bad('base64', 'base64 must be standard, padded base64 text of at most 1 MiB of bytes');
  return Buffer.from(v, 'base64');
}

function parseUpload(body: unknown): { contentType: string; bytes: Buffer } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw bad('body', 'Body must be an object with contentType and base64');
  const b = body as Record<string, unknown>;
  for (const k of Object.keys(b)) if (k !== 'contentType' && k !== 'base64') throw bad('body', 'Unknown field');
  if (typeof b['contentType'] !== 'string') throw bad('contentType', 'contentType must be application/pdf, image/jpeg or image/png');
  return { contentType: b['contentType'], bytes: decodeBase64(b['base64']) };
}

export function evidenceHandlers(deps: { svc: QualificationEvidenceService; db: Database }): Record<string, Handler> {
  const { svc, db } = deps;
  const compliance = (req: HttpRequest) => requireStaff(req, COMPLIANCE_ROLE);
  /** A member that does not exist is NOT_FOUND, like a malformed id; a member with no copies is an empty list. */
  const knownMember = async (id: string): Promise<void> => {
    if (!UUID.test(id)) throw new DomainError('NOT_FOUND', 'No such member');
    const r = await db.query('select 1 from identity.user_account where party_id = $1', [id]);
    if (r.rows.length === 0) throw new DomainError('NOT_FOUND', 'No such member');
  };
  return {
    uploadMyQualificationEvidence: route(async (req) => {
      const p = requirePrincipal(req);
      await svc.assertOn(p.partyId);
      const key = requireIdempotencyKey(req);
      const input = parseUpload(req.body);
      return created(await svc.store(p.partyId, input, key, req.now));
    }),
    listAdminQualificationEvidence: route(async (req) => {
      const p = compliance(req);
      await svc.assertOn(p.partyId);
      const id = req.params['id'] ?? '';
      await knownMember(id);
      return ok({ items: await svc.list(id) });
    }),
    getAdminQualificationEvidence: route(async (req) => {
      const p = compliance(req);
      await svc.assertOn(p.partyId);
      const documentId = req.params['documentId'] ?? '';
      if (!DOCUMENT_ID_PATTERN.test(documentId)) throw new DomainError('NOT_FOUND', 'No such document');
      const r = await svc.read({ partyId: p.partyId, role: COMPLIANCE_ROLE }, req.params['id'] ?? '', documentId, req.now);
      return { status: 200, headers: NO_STORE, body: { documentId: r.documentId, contentType: r.contentType, size: r.size, base64: r.bytes.toString('base64') } };
    }),
  };
}

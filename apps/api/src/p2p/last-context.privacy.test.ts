// T-1393 (TST-PAY-010, send-again prefill, least data and contract; REQ-PAY-010): GET /p2p/recipients/{partyId}/last-context, built by
// T-1391, answers the five wizard keys and nothing else, and never reads the recipient's own records. (a) the exact key sets; (b) R's
// T-1101 profile, T-1103 qualification (with a reviewer note) and evidence row never show in any answer; (c) the reader's module text holds
// no `identity.` reference and names only the four `ops` tables; (d) the routes, the HEADER_OPS table, the SDK and the contract hold.
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, Secret, uuidv7 } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { RecipientProfileService } from '../identity/recipient-profile.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { runLoad } from '../wallet/loads.ts';
import { RECIPIENT_CONTEXT_FLAG, SEND_WIZARD_FLAG } from './send.ts';

const NOW = new Date('2026-11-10T09:00:00Z');
const read = (rel: string) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
const READER = read('./last-context.ts');
const OPENAPI = read('../../../../contracts/openapi.yaml');
const CLIENT = read('../../../../packages/sdk/src/client.ts');
const FIVE = ['category', 'israelConnection', 'organizationId', 'qualificationBasis', 'recipientName'];

// R's own records: every one of these strings must stay out of every answer.
const R_PROGRAM = 'ZZPROFILE-program-Machon-Gold';
const R_CONNECTION = 'ZZPROFILE-connection-grandmother-in-Haifa';
const R_NOTE = 'ZZNOTE-reviewer-says-scan-is-blurry';
const R_DOC = `doc_${'q'.repeat(26)}`;
const R_EVIDENCE_REF = 'ZZEVIDENCE-ref-0001';

let db: TestDatabase;
let app: App;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
let n = 0;
const fresh = () => `last-ctx-priv-${++n}-${Math.random().toString(36).slice(2, 8)}`;

interface Member {
  partyId: string;
  access: string;
  stepUp: string;
}

async function register(phone: string): Promise<Member> {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'he' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'iphone-1', deviceName: 'Noa', response: await device.register(r1.options!) });
  const access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  const stepUp = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
  const session = await s.kyc.start(principal.partyId, 'T1', `kyc-${principal.partyId}`, NOW);
  await dispatch(app, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-kyc-${principal.partyId}`, sessionId: session.sessionId, status: 'approved' }), now: NOW });
  return { partyId: principal.partyId, access, stepUp };
}

const send = (from: Member, body: Record<string, unknown>) => dispatch(app, { method: 'POST', url: '/v1/transfers', headers: { authorization: `Bearer ${from.access}`, 'idempotency-key': fresh(), 'x-step-up': from.stepUp }, rawBody: JSON.stringify(body), now: NOW });
const get = (m: Member, partyId: string) => dispatch(app, { method: 'GET', url: `/v1/p2p/recipients/${partyId}/last-context`, headers: { authorization: `Bearer ${m.access}` }, rawBody: '', now: NOW });
const ils = (minor: string) => ({ minor, currency: 'ILS' });
const fund = (m: Member, minor: bigint) => runLoad(app.services.loads, { payerPartyId: m.partyId, memberPartyId: m.partyId, method: 'card', amount: money(minor, 'ILS'), paymentMethodId: 'pm_ok' }, `fund-${m.partyId}-${minor}`, NOW);
const WIZARD = { recipientName: 'Dani Levi', category: 'camper', israelConnection: 'Camp Ramah this summer', qualificationBasis: 'youth_program_or_camp', organizationId: 'camp-zuz' };

let a: Member;
let c: Member;
let r: Member;
let sendA: Awaited<ReturnType<typeof send>>;
let sendC: Awaited<ReturnType<typeof send>>;

beforeAll(async () => {
  db = await createTestDatabase();
  const host = new SimulatorHost();
  const flags = new StaticFlags(undefined, { 'wallet.enabled': true });
  const on = new Set(['p2p.enabled', SEND_WIZARD_FLAG, RECIPIENT_CONTEXT_FLAG, 'phase1.recipientProfile']);
  const isOn = (k: string) => on.has(k) || flags.isOn(k);
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: { isOn, keys: () => flags.keys() }, pii, identity: new PostgresIdentityRepository(db, pii), sendWizardOrganizations: [{ id: 'camp-zuz', name: 'Camp Zuz Fund' }] });
  a = await register('+972501393001');
  c = await register('+972501393002');
  r = await register('+972501393003');
  await db.query('update ops.risk_limit set p2p_monthly_minor = 100000000000');
  await fund(a, 900_000n);
  await fund(c, 900_000n);

  // R's own records (T-1101 profile, T-1103 qualification with a reviewer note, T-1216 evidence row).
  await new RecipientProfileService({ db, pii, flags: { isOn: () => true, keys: () => [] } }).set(r.partyId, { category: 'rabbi', program: R_PROGRAM, israelConnection: R_CONNECTION }, NOW);
  const reviewer = uuidv7(NOW);
  await db.query(`insert into identity.qualification (party_id, status, reason_code, reviewer_party_id, requested_at, decided_at, updated_at) values ($1, 'rejected', 'other', $2, $3, $3, $3)`, [r.partyId, reviewer, NOW]);
  await db.query(`insert into identity.qualification_history (id, party_id, revision, status, reason_code, note, reviewer_party_id, recorded_at) values ($1, $2, 1, 'rejected', 'other', $3, $4, $5)`, [uuidv7(NOW), r.partyId, pii.seal(R_NOTE, 'qualification.note'), reviewer, NOW]);
  await db.query(
    `insert into identity.qualification_evidence (id, document_id, party_id, revision, content_type, size_bytes, cipher_sha256, wrapped_key, key_id, uploaded_at, idempotency_key) values ($1, $2, $3, 1, 'application/pdf', 10, $4, $5, 'kek-1', $6, $7)`,
    [uuidv7(NOW), R_DOC, r.partyId, randomBytes(32), randomBytes(16), NOW, R_EVIDENCE_REF],
  );
  const planted = await db.query<{ n: number }>(`select (select count(*) from identity.recipient_profile)::int + (select count(*) from identity.qualification)::int + (select count(*) from identity.qualification_evidence)::int as n`);
  expect(planted.rows[0]!.n).toBe(3);

  // A sends R with the wizard values; C sends R with no context; every send goes through POST /transfers.
  sendA = await send(a, { toPartyId: r.partyId, amount: ils('5000'), recipientContext: WIZARD });
  // With the wizard on a send must carry the whole context, so C sends with the wizard and context flags off: no context rows, answer `{}`.
  on.delete(SEND_WIZARD_FLAG);
  on.delete(RECIPIENT_CONTEXT_FLAG);
  try {
    sendC = await send(c, { toPartyId: r.partyId, amount: ils('5000') });
  } finally {
    on.add(SEND_WIZARD_FLAG);
    on.add(RECIPIENT_CONTEXT_FLAG);
  }
}, 120_000);
afterAll(async () => db.close());

describe('(a) least data: the five keys and nothing else', () => {
  it('the sends were made through POST /transfers', () => {
    expect(sendA.status).toBe(201);
    expect(sendC.status).toBe(201);
  });

  it('the body carries `context` and nothing else, and `context` carries exactly the five keys', async () => {
    const res = await get(a, r.partyId);
    expect(res.status).toBe(200);
    const body = res.body as { context: Record<string, unknown> };
    expect(Object.keys(body)).toEqual(['context']);
    expect(Object.keys(body.context).sort()).toEqual(FIVE);
    expect(body.context).toEqual(WIZARD);
  });

  it('no transfer id, amount, date, state or other field appears anywhere in the answer', async () => {
    const tid = (sendA.body as { id: string }).id;
    const text = JSON.stringify((await get(a, r.partyId)).body);
    expect(text).not.toContain(tid);
    for (const key of ['id', 'amount', 'state', 'createdAt', 'at', 'currency', 'toPartyId', 'fromPartyId', 'displayName', 'name', 'status']) expect(text).not.toContain(`"${key}"`);
    expect(text).not.toContain('5000');
    expect(text).not.toContain('2026-11-10');
    expect(text).not.toContain('settled');
  });
});

describe("(b) the recipient's own records are never read", () => {
  const secrets = [R_PROGRAM, R_CONNECTION, R_NOTE, R_DOC, R_EVIDENCE_REF, 'rabbi', 'ZZPROFILE', 'ZZNOTE', 'ZZEVIDENCE'];
  const answers = async () => [
    ['A (sent R with the wizard)', await get(a, r.partyId)],
    ['C (sent R without context)', await get(c, r.partyId)],
    ['R (about themselves)', await get(r, r.partyId)],
  ] as const;

  it('no answer to A, C or R contains any text of R\'s profile, qualification note or evidence row', async () => {
    for (const [who, res] of await answers()) {
      expect(res.status, who).toBe(200);
      const text = JSON.stringify(res.body);
      for (const s of secrets) expect(text, `${who} leaked ${s}`).not.toContain(s);
    }
  });

  it('C, who sent R without context, and R, who sent nobody, are answered an empty object, not R\'s profile', async () => {
    expect((await get(c, r.partyId)).body).toEqual({});
    expect((await get(r, r.partyId)).body).toEqual({});
  });

  it("A's answer holds A's own words, not R's profile category or connection", async () => {
    const ctx = ((await get(a, r.partyId)).body as { context: Record<string, string> }).context;
    expect(ctx.category).toBe('camper');
    expect(ctx.israelConnection).toBe('Camp Ramah this summer');
  });
});

describe('(c) the reader reads only the four ops tables', () => {
  const ALLOWED = ['ops.transfer', 'ops.transfer_event', 'ops.transfer_recipient_context', 'ops.transfer_send_wizard'];
  // Schemas: the directories under db/migrations, plus `ops`. The reader's own aliases must not collide with one.
  const SCHEMAS = [...new Set([...fs.readdirSync(new URL('../../../../db/migrations/', import.meta.url)), 'ops'])];
  // The imports as they are today. recipient-profile.ts is imported for constants and one pure text helper only (`CONNECTION_MAX`,
  // `RECIPIENT_CATEGORIES`, `freeText`): it reads no table. pii and db are type-only, so the reader holds no runtime handle but `this.d`.
  const IMPORTS = [
    'type ../crypto/pii.ts {PiiCipher}',
    'type ../db.ts {Database}',
    'value ../identity/recipient-profile.ts {CONNECTION_MAX,freeText,RECIPIENT_CATEGORIES}',
    'value ./qualification-basis.ts {QUALIFICATION_BASES}',
    'value ./send.ts {CONTEXT_COL,NAME_COL,RECIPIENT_NAME_MAX}',
  ];
  // Comments are prose ("from their sealed columns"); only code is scanned. A `//` counts as a comment only at line start or after
  // whitespace, so `'https://'` inside a string is kept.
  const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1');
  const importsOf = (s: string) => [...code(s).matchAll(/^import\s+(type\s+)?\{([^}]*)\}\s+from\s+'([^']+)';?/gm)].map((m) => `${m[1] ? 'type' : 'value'} ${m[3]} {${m[2]!.split(',').map((x) => x.trim()).filter(Boolean).join(',')}}`);
  const body = (s: string) => code(s).replace(/^import\s[^;]*;?$/gm, '');
  const tablesNamed = (s: string) => [...body(s).matchAll(/\b(?:from|join)\s+(?!lateral\b)([a-z_]\w*(?:\.\w+)?)/gi)].map((m) => m[1]!.toLowerCase());
  const keywords = (s: string) => [...body(s).matchAll(/\b(?:from|join)\s/gi)].length;

  const plant_onComma = () => `${READER}\nconst q = \`select 1 from ops.transfer t join ops.transfer_send_wizard w on w.transfer_id = t.id, ops.risk_limit k\`;\n`;

  /** Every way the module text can break the rule; an empty list is a pass. */
  function violations(s: string): string[] {
    const out: string[] = [];
    if (/identity\./i.test(s)) out.push('identity. reference');
    const b = body(s);
    // Refusing every `"` is deliberate: the reader has none today (JSDoc is stripped), and any future one must come with an update to this guard.
    if (b.includes('"')) out.push('double quote (a quoted identifier)');
    if (b.includes('${')) out.push('interpolation');
    if (/\b(?:require|import)\s*\(/.test(b)) out.push('dynamic import');
    const named = tablesNamed(s);
    for (const t of named) if (!ALLOWED.includes(t)) out.push(`table ${t}`);
    if (keywords(s) - (b.match(/\blateral\b/gi)?.length ?? 0) !== named.length) out.push('a from/join keyword without a plain table name');
    if (/\b(?:from|join)\s+[\w.]+(?:\s+(?:as\s+)?\w+)?\s*,/i.test(b)) out.push('comma join');
    // Any schema-qualified name anywhere (after an `on` clause comma, say) must be one of the four tables.
    for (const m of b.matchAll(new RegExp(`\\b(?:${SCHEMAS.join('|')})\\.\\w+`, 'gi'))) if (!ALLOWED.includes(m[0].toLowerCase())) out.push(`qualified name ${m[0]}`);
    if (JSON.stringify(importsOf(s)) !== JSON.stringify(IMPORTS)) out.push('imports differ');
    return out;
  }

  it('(1) the module text has no `identity.` reference at all', () => {
    expect(READER).not.toMatch(/identity\./i);
    // The scan cannot pass by reading nothing: the legitimate import has a slash, not a dot, and the legitimate column is allowed.
    expect(READER).toContain('../identity/recipient-profile.ts');
    expect(READER).toContain('qualification_basis');
  });

  it('(2) every table after a from or a join is one of the four ops tables, and all four are read', () => {
    const named = tablesNamed(READER);
    for (const t of named) expect(ALLOWED, `the reader names ${t}`).toContain(t);
    expect([...new Set(named)].sort()).toEqual([...ALLOWED].sort());
  });

  it('(3) the reader holds no quoted or interpolated SQL, no comma join, no dynamic import, and exactly today\'s imports', () => {
    expect(importsOf(READER)).toEqual(IMPORTS);
    expect(violations(READER)).toEqual([]);
  });

  it("the reader's aliases do not collide with a schema name", () => {
    expect(SCHEMAS).toEqual(expect.arrayContaining(['ops', 'identity', 'ledger']));
    for (const alias of ['t', 'c', 'w', 'e', 'ce', 'd', 'this', 'r', 'o']) expect(SCHEMAS).not.toContain(alias);
  });

  it('the scanners refuse each planted break', () => {
    expect(violations(plant_onComma())).toContain('qualified name ops.risk_limit');
    const plant = (extra: string) => `${READER}\n${extra}\n`;
    expect(violations(plant("const q = 'select 1 from identity.recipient_profile';"))).toContain('identity. reference');
    expect(violations(plant("const q = 'select 1 from \"identity\".\"qualification\"';"))).toEqual(expect.arrayContaining(['double quote (a quoted identifier)']));
    expect(violations(plant("const q = `select 1 from ops.transfer t, ops.transfer_note n`;"))).toEqual(expect.arrayContaining(['comma join']));
    expect(violations(plant("const q = `select 1 from ops.transfer t, ops.transfer_event n`;"))).toEqual(expect.arrayContaining(['comma join']));
    expect(violations(plant("const q = `select 1 from ${TABLE} t`;"))).toEqual(expect.arrayContaining(['interpolation', 'a from/join keyword without a plain table name']));
    expect(violations(plant("const q = `select 1 from ops.transfer join ops.risk_limit on true`;"))).toContain('table ops.risk_limit');
    expect(violations(`import { TABLE } from './tables.ts';\n${READER}`)).toContain('imports differ');
    expect(violations(READER.replace("import type { Database }", 'import { Database }'))).toContain('imports differ');
    expect(violations(plant('const m = await import(\'../identity/x.ts\');'))).toContain('dynamic import');
    // A `//` inside a string is not a comment, so SQL after it is still scanned.
    expect(violations(plant("const q = 'https://x' + 'select 1 from ops.risk_limit';"))).toContain('table ops.risk_limit');
  });
});

describe('(d) the contract and the SDK hold', () => {
  const opBlock = OPENAPI.slice(OPENAPI.indexOf('  /p2p/recipients/{partyId}/last-context:'), OPENAPI.indexOf('  /p2p/recipient-invites:'));
  const schemaAt = (name: string) => {
    const start = OPENAPI.indexOf(`\n    ${name}:\n`);
    return OPENAPI.slice(start + 1, OPENAPI.indexOf('\n    Transfer:\n', start));
  };

  it('is a GET with no Idempotency-Key and no step-up in the contract, and HEADER_OPS has no entry for it', () => {
    expect(opBlock).toContain('operationId: getLastRecipientContext');
    expect(opBlock).toMatch(/^ {4}get:/m);
    expect(opBlock).not.toMatch(/^ {4}(post|put|patch|delete):/m);
    const params = opBlock.slice(opBlock.indexOf('      parameters:'), opBlock.indexOf('      responses:'));
    expect(params).not.toMatch(/Idempotency-Key|X-Step-Up|IdempotencyKey|StepUp/);
    expect(params).toContain('name: partyId');
    const start = CLIENT.indexOf('const HEADER_OPS');
    const table = CLIENT.slice(start, CLIENT.indexOf('\n};', start));
    expect(table).toContain("'post /transfers'");
    expect(table).not.toContain('getLastRecipientContext');
    expect(table).not.toContain('last-context');
    expect(table).not.toMatch(/'get \/p2p\/recipients/);
  });

  it('the generated SDK holds getLastRecipientContext and LastRecipientContext', () => {
    const generated = read('../../../../packages/sdk/src/schema.generated.ts');
    expect(generated).toContain('getLastRecipientContext');
    expect(generated).toContain('LastRecipientContext');
    expect(generated).toContain('/p2p/recipients/{partyId}/last-context');
  });

  it('`LastRecipientContext` and the answer\'s `context` object refuse extra properties', () => {
    expect(schemaAt('LastRecipientContext')).toMatch(/additionalProperties: false/);
    expect(opBlock).toMatch(/schema:\n\s+type: object\n\s+additionalProperties: false\n\s+properties:\n\s+context: \{ \$ref: "#\/components\/schemas\/LastRecipientContext" \}/);
    const props = [...schemaAt('LastRecipientContext').matchAll(/^ {8}(\w+):/gm)].map((m) => m[1]).sort();
    expect(props).toEqual(FIVE);
  });
});

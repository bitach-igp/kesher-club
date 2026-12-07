// TST-WAL-002 the per-diem home (T-1220, REQ-WAL-002, R6): an institution's own approved US banking entity, with KYB open and the ref
// stored under the per-diem provider, answers `h:<entity ref>`. No link, a platform link (with or without a shared account), a pending,
// needs_info or rejected own link, a closed KYB, another provider's ref and a ref of another shape each answer undefined. The latest row
// wins. The read makes no port call, writes nothing, and runs inside a caller's transaction when given one.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { ApprovalService } from '../approvals/service.ts';
import { AuditService } from '../audit/service.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import type { SqlClient } from '../db.ts';
import { KybGate } from '../institutions/kyb-gate.ts';
import { InstitutionKyb, type KybStatus } from '../institutions/kyb.ts';
import { InstitutionUsBanking } from '../institutions/us-banking.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { decideKyb } from '../test-institution.ts';
import { perDiemHome } from './per-diem-home.ts';

let db: TestDatabase;
let host: SimulatorHost;
let banking: InstitutionUsBanking;
let kybGate: KybGate;
let home: (institutionId: string, client?: SqlClient) => Promise<string | undefined>;
const NOW = new Date('2026-12-07T09:00:00Z');
const IP = '198.51.100.4';
const PROVIDER = 'simulator';
const sim = () => host.simulators['institution-banking'];
let n = 0;

async function institution(kyb: KybStatus | null = 'approved'): Promise<string> {
  const id = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [id]);
  if (kyb) await decideKyb(db, id, kyb);
  return id;
}
/** Links the institution's own entity; the bank then decides as the legal name's fixture says. Answers the entity ref. */
async function own(id: string, fixture: 'ent_ok' | 'ent_rejected' | 'ent_needs_info' = 'ent_ok'): Promise<string> {
  n += 1;
  await banking.link(id, uuidv7(NOW), { holder: 'institution', usEntity: { legalName: `${fixture} Friends ${n}`, ein: '12-3456789' } }, `own-link-${n}-0001`, IP, NOW);
  const ref = (await banking.account(id))!.ref!;
  await banking.onProviderApplication(ref, sim().decide(ref), NOW);
  return ref;
}
const status = async (id: string) => (await banking.account(id))?.status;
const setRef = (id: string, externalId: string) => db.query(`update ops.external_ref set external_id = $2 where entity_type = 'institution_us_banking' and entity_id = $1`, [id, externalId]);
const event = (id: string, holder: string, st: string, shares = false) =>
  db.query(`insert into org.institution_us_banking_event (id, institution_id, holder, status, shares_platform_account, at) values ($1, $2, $3, $4, $5, $6)`, [uuidv7(NOW), id, holder, st, shares, NOW]);
const rowCounts = async (): Promise<string> =>
  JSON.stringify((await db.query(`select 'event' as t, count(*)::text as c from org.institution_us_banking_event union all select 'ref', count(*)::text from ops.external_ref union all select 'key', count(*)::text from org.us_banking_key`)).rows);

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  const audit = new AuditService(db);
  kybGate = new KybGate(new InstitutionKyb(db, new ApprovalService(db), audit));
  const platform = await sim().createEntity({ holder: 'platform', institutionId: uuidv7(NOW), legalName: 'holder_platform_subaccounts Israel Global Pay, LLC', ein: '98-7654321', idempotencyKey: 'platform-setup-0001' });
  sim().decide(platform.entityRef);
  banking = new InstitutionUsBanking({ db, flags: new StaticFlags(undefined, { 'institutions.usBanking': true }), audit, kyb: kybGate, registry: host.registry, platformEntityRef: () => platform.entityRef });
  home = perDiemHome({ banking, kyb: kybGate, provider: PROVIDER });
});
afterAll(async () => db.close());

describe('perDiemHome (T-1220)', () => {
  it('an approved own link with KYB approved answers h:<entity ref>', async () => {
    const id = await institution();
    const ref = await own(id);
    expect(await status(id)).toBe('approved');
    expect(await home(id)).toBe(`h:${ref}`);
  });

  it('KYB approved with limits still opens us_banking', async () => {
    const id = await institution('approved_with_limits');
    const ref = await own(id);
    expect(await home(id)).toBe(`h:${ref}`);
  });

  it('no link answers undefined', async () => {
    expect(await home(await institution())).toBeUndefined();
  });

  it('a platform link has no home, with and without a shared account', async () => {
    const id = await institution();
    await banking.link(id, uuidv7(NOW), { holder: 'platform' }, 'plat-link-0001', undefined, NOW);
    expect(await status(id)).toBe('approved');
    expect((await banking.account(id))?.holder).toBe('platform');
    expect(await home(id)).toBeUndefined();
    const shared = await institution();
    await banking.link(shared, uuidv7(NOW), { holder: 'platform' }, 'plat-link-0002', undefined, NOW);
    await event(shared, 'platform', 'approved', true);
    expect((await banking.account(shared))?.sharesPlatformAccount).toBe(true);
    expect(await home(shared)).toBeUndefined();
  });

  it('a pending, needs_info or rejected own link has no home', async () => {
    const pending = await institution();
    n += 1;
    await banking.link(pending, uuidv7(NOW), { holder: 'institution', usEntity: { legalName: `ent_ok Friends ${n}`, ein: '12-3456789' } }, `pend-link-${n}-0001`, IP, NOW);
    expect(await status(pending)).toBe('pending');
    expect(await home(pending)).toBeUndefined();
    const needs = await institution();
    await own(needs, 'ent_needs_info');
    expect(await status(needs)).toBe('needs_info');
    expect(await home(needs)).toBeUndefined();
    const rejected = await institution();
    await own(rejected, 'ent_rejected');
    expect(await status(rejected)).toBe('rejected');
    expect(await home(rejected)).toBeUndefined();
  });

  it('a KYB that does not allow us_banking has no home (no decision, needs more info, rejected)', async () => {
    for (const k of [null, 'needs_more_info', 'rejected'] as const) {
      const id = await institution(k);
      await own(id);
      expect(await status(id)).toBe('approved');
      expect(await home(id), String(k)).toBeUndefined();
    }
  });

  it('a ref stored under another provider has no home, and is a home for that provider', async () => {
    const id = await institution();
    const ref = await own(id);
    await db.query(`update ops.external_ref set provider = 'crowded' where entity_type = 'institution_us_banking' and entity_id = $1`, [id]);
    expect((await banking.account(id))?.provider).toBe('crowded');
    expect(await home(id)).toBeUndefined();
    expect(await perDiemHome({ banking, kyb: kybGate, provider: 'crowded' })(id)).toBe(`h:${ref}`);
  });

  it('a ref with a colon, a space, nothing or 65 characters is never turned into a home; 64 is', async () => {
    const id = await institution();
    await own(id);
    for (const bad of ['ch:123', 'has space', 'a'.repeat(65)]) {
      await setRef(id, bad);
      expect(await home(id), bad).toBeUndefined();
    }
    await setRef(id, 'a'.repeat(64));
    expect(await home(id)).toBe(`h:${'a'.repeat(64)}`);
  });

  it('a link with no stored ref has no home', async () => {
    const id = await institution();
    await event(id, 'institution', 'approved');
    expect(await banking.account(id)).toMatchObject({ status: 'approved' });
    expect(await home(id)).toBeUndefined();
  });

  it('the latest row by seq wins: a later rejected after approved answers undefined', async () => {
    const id = await institution();
    const ref = await own(id);
    expect(await home(id)).toBe(`h:${ref}`);
    await event(id, 'institution', 'rejected');
    expect(await home(id)).toBeUndefined();
    await event(id, 'institution', 'approved');
    expect(await home(id)).toBe(`h:${ref}`);
  });

  it('two institutions with their own links answer their own two homes', async () => {
    const a = await institution();
    const b = await institution();
    const ra = await own(a);
    const rb = await own(b);
    expect(ra).not.toBe(rb);
    expect(await home(a)).toBe(`h:${ra}`);
    expect(await home(b)).toBe(`h:${rb}`);
  });

  it('makes no port call and writes no row', async () => {
    const id = await institution();
    await own(id);
    const other = await institution();
    const resolve = vi.spyOn(host.registry, 'resolve');
    const before = await rowCounts();
    await home(id);
    await home(other);
    expect(resolve).not.toHaveBeenCalled();
    expect(await rowCounts()).toBe(before);
    resolve.mockRestore();
  });

  it('reads inside a caller transaction, seeing its uncommitted rows', async () => {
    const id = await institution();
    const ref = await own(id);
    await db
      .transaction(async (tx) => {
        await tx.query(`insert into org.institution_us_banking_event (id, institution_id, holder, status, at) values ($1, $2, 'institution', 'rejected', $3)`, [uuidv7(NOW), id, NOW]);
        expect(await home(id, tx)).toBeUndefined();
        throw new Error('roll back');
      })
      .catch(() => undefined);
    expect(await home(id)).toBe(`h:${ref}`);
  });
});

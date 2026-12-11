// T-1441 linkEntry (TST-LED-003, TST-WAL-008): a projection row whose bank payment ref is an ops.transfer's gets ONE ledger.projection_link, at ingest
// or on a later (overlapping) listing. PGlite, the member-account simulator, transfers made with `creditPerDiem`. The link names a transfer and never
// changes it. The home side is read through a test-local source until T-1438 merges.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { fixedClock, MemberAccountSimulator } from '@zuz/ports';
import { StaticFlags } from '../billing/capabilities.ts';
import { linkRef } from '../ops/external-ref.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF } from '../wallet/member-accounts.ts';
import { creditPerDiem } from '../wallet/per-diem-credit.ts';
import { legMemo } from '../wallet/per-diem-leg.ts';
import { ensureAccount, perDiemSource, ProjectionService, type ProjectionSource } from './projection.ts';
import { linkEntry } from './projection-link.ts';

const PROVIDER = 'sim';
const usd = (n: bigint) => money(n, 'USD');
const day = (d: number) => new Date(Date.UTC(2026, 11, d));
const ON = new StaticFlags(undefined, { 'ledger.projection': true, 'wallet.perDiem': true });
const WINDOW = { from: day(1), to: day(3), now: day(3) };

let db: TestDatabase;
let n = 0;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(() => db.close());

/** A fresh institution with a funded home and one student with a per-diem, both with projection accounts. */
async function world() {
  const k = ++n;
  const sim = new MemberAccountSimulator(fixedClock('2026-12-01T00:00:00Z'));
  const home = `h:link${k}`;
  const inst = uuidv7(day(1));
  const enrolment = uuidv7(day(1));
  const party = uuidv7(day(1));
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [inst]);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, inst, party]);
  const opened = await sim.openAccount({ subjectId: enrolment, homeRef: home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415559${String(1000 + k)}` } }, `open-${enrolment}`);
  if (!('accountRef' in opened)) throw new Error('no account');
  const accountRef = opened.accountRef;
  await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: PROVIDER, externalId: accountRef });
  sim.fundHome(home, usd(100_000n));
  const transfers = new TransferService(db);
  const homeSource: ProjectionSource = {
    kind: 'home',
    provider: PROVIDER,
    async *rows(_ref, from, to) {
      for (const r of sim.homeRows(home)) if (Date.parse(r.postedAt) >= from.getTime() && Date.parse(r.postedAt) < to.getTime()) yield { transactionRef: r.transactionRef, ...(r.paymentRef !== undefined ? { paymentRef: r.paymentRef } : {}), kind: r.kind, amount: r.amount, postedAt: new Date(r.postedAt) };
    },
    figures: async () => ({ balance: sim.homeBalance(home) }),
  };
  const svc = new ProjectionService({ db, flags: ON, sources: { per_diem: perDiemSource(sim, PROVIDER), home: homeSource } });
  const perDiemId = await ensureAccount(db, { kind: 'per_diem', subjectId: enrolment, accountRef, provider: PROVIDER, currency: 'USD', market: 'US', now: day(1) });
  const homeId = await ensureAccount(db, { kind: 'home', subjectId: inst, accountRef: home, provider: PROVIDER, currency: 'USD', market: 'US', now: day(1) });
  const key = `allowance:link${k}:2026-12-01:${party}`;
  const deps = { db, flags: ON, transfers, port: sim, provider: PROVIDER, homeOf: async () => home };
  return {
    sim, home, accountRef, perDiemId, homeId, key, transfers,
    credit: (cents: bigint) => creditPerDiem(deps, { key, enrolmentId: enrolment, amount: usd(cents) }, day(1)),
    ingest: async () => {
      await svc.ingestWindow({ accountId: perDiemId, ...WINDOW });
      await svc.ingestWindow({ accountId: homeId, ...WINDOW });
    },
  };
}

const links = (accountId: string) =>
  db.query<{ entry_id: string; transfer_id: string }>(`select l.entry_id, l.transfer_id from ledger.projection_link l join ledger.projection_entry e on e.id = l.entry_id where e.account_id = $1`, [accountId]);
const count = async (sql: string, p: unknown[] = []) => BigInt((await db.query<{ n: string }>(sql, p)).rows[0]!.n);
type World = Awaited<ReturnType<typeof world>>;
const allLinks = (w: World) => count('select count(*) as n from ledger.projection_link l join ledger.projection_entry e on e.id = l.entry_id where e.account_id in ($1, $2)', [w.perDiemId, w.homeId]);

describe('linkEntry (T-1441)', () => {
  // TST-LED-003
  it('L1 a settled home-to-per-diem credit: both rows link to the same transfer, once, after two ingests', async () => {
    const w = await world();
    const c = await w.credit(2_500n);
    expect(c.status).toBe('settled');
    await w.ingest();
    await w.ingest();
    const [pd, hm] = [await links(w.perDiemId), await links(w.homeId)];
    expect(pd.rows).toHaveLength(1);
    expect(hm.rows).toHaveLength(1);
    expect(pd.rows[0]!.transfer_id).toBe(c.transferId);
    expect(hm.rows[0]!.transfer_id).toBe(c.transferId);
    expect(await allLinks(w)).toBe(2n);
  });

  it('L2 a row listed before its transfer stored the ref: no link on the first ingest, linked on the next, with the transfer untouched', async () => {
    const w = await world();
    // The bank moved the money (the answer was lost): the key's move exists, the transfer has no payment ref yet.
    const moved = await w.sim.move({ fromRef: w.home, toRef: w.accountRef, amount: usd(900n), memo: legMemo(w.key) }, w.key);
    expect(moved.status).toBe('sent');
    await w.ingest();
    expect(await allLinks(w)).toBe(0n);
    const c = await w.credit(900n);
    expect(c.status).toBe('settled');
    const before = await w.transfers.get(c.transferId);
    const journals = await count('select count(*) as n from ledger.journal');
    await w.ingest();
    expect((await links(w.perDiemId)).rows.map((r) => r.transfer_id)).toEqual([c.transferId]);
    expect((await links(w.homeId)).rows.map((r) => r.transfer_id)).toEqual([c.transferId]);
    expect(await w.transfers.get(c.transferId)).toEqual(before);
    expect(await count('select count(*) as n from ledger.journal')).toBe(journals);
  });

  it('L3 a vendor-posted credit (no payment ref) links nothing and raises no error', async () => {
    const w = await world();
    w.sim.credit(w.accountRef, usd(700n));
    await w.ingest();
    expect(await count('select count(*) as n from ledger.projection_entry where account_id in ($1, $2)', [w.perDiemId, w.homeId])).toBe(2n);
    expect(await allLinks(w)).toBe(0n);
  });

  it('L4 a payment ref of another provider links nothing', async () => {
    const w = await world();
    const c = await w.credit(1_100n);
    const other = new ProjectionService({ db, flags: ON, sources: { per_diem: perDiemSource(w.sim, 'other') } });
    const id = await ensureAccount(db, { kind: 'per_diem', subjectId: uuidv7(), accountRef: w.accountRef, provider: 'other', currency: 'USD', market: 'US', now: day(1) });
    const r = await other.ingestWindow({ accountId: id, ...WINDOW });
    expect(r.posted).toBe(1);
    expect((await links(id)).rows).toHaveLength(0);
    expect(c.status).toBe('settled');
  });

  // TST-WAL-008
  it('L5 every linked row has its transfer\'s amount and currency (asserted, not repaired)', async () => {
    const w = await world();
    await w.credit(3_300n);
    await w.ingest();
    const r = await db.query<{ e_amount: string; e_cur: string; t_amount: string; t_cur: string }>(
      `select e.amount_minor as e_amount, e.currency::text as e_cur, t.amount_minor as t_amount, t.currency::text as t_cur
       from ledger.projection_link l join ledger.projection_entry e on e.id = l.entry_id join ops.transfer t on t.id = l.transfer_id where e.account_id in ($1, $2)`,
      [w.perDiemId, w.homeId],
    );
    expect(r.rows).toHaveLength(2);
    for (const x of r.rows) {
      expect(BigInt(x.e_amount)).toBe(BigInt(x.t_amount));
      expect(BigInt(x.e_amount)).toBe(3_300n);
      expect(x.e_cur).toBe(x.t_cur);
    }
  });

  it('L6 a link is written once: a second call changes nothing, and no vendor ref lands in a ledger column', async () => {
    const w = await world();
    const c = await w.credit(400n);
    await w.ingest();
    const entry = (await links(w.perDiemId)).rows[0]!.entry_id;
    const before = (await db.query(`select * from ledger.projection_link where entry_id = $1`, [entry])).rows;
    const ref = (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'perdiem_payment' and entity_id = $1`, [c.transferId])).rows[0]!.external_id;
    expect(await linkEntry(db, { entryId: entry, provider: PROVIDER, paymentRef: ref, now: day(9) })).toBe(false);
    expect((await db.query(`select * from ledger.projection_link where entry_id = $1`, [entry])).rows).toEqual(before);
    expect(JSON.stringify(before)).not.toContain(ref);
  });

  it('L7 a row the listing now shows differently is not linked (it opens its case instead)', async () => {
    const w = await world();
    await w.sim.move({ fromRef: w.home, toRef: w.accountRef, amount: usd(600n), memo: legMemo(w.key) }, w.key);
    const inner = perDiemSource(w.sim, PROVIDER);
    const bumped: ProjectionSource = { ...inner, rows: (ref, from, to) => (async function* () { for await (const r of inner.rows(ref, from, to)) yield { ...r, amount: usd(r.amount.minor + 1n) }; })() };
    const svc = (source: ProjectionSource) => new ProjectionService({ db, flags: ON, sources: { per_diem: source } });
    await svc(inner).ingestWindow({ accountId: w.perDiemId, ...WINDOW });
    await w.credit(600n);
    const r = await svc(bumped).ingestWindow({ accountId: w.perDiemId, ...WINDOW });
    expect(r).toMatchObject({ posted: 0, seen: 1, changed: 1 });
    expect((await links(w.perDiemId)).rows).toHaveLength(0);
  });
});

import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';

// T-1436 projection tables (REQ-LED-002, REQ-LED-003): memo tables the bank's reports fill, insert-only, one-sided.
const PROJECTION_TABLES = ['projection_account', 'projection_entry', 'projection_balance', 'projection_link'] as const;
const at = '2026-12-11T10:00:00Z';

describe('projection tables', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await createTestDatabase();
  });
  afterAll(async () => {
    await db.close();
  });

  const app = <T>(fn: (c: TestDatabase) => Promise<T>) => db.asRole('club_app', () => fn(db));

  async function account(kind = 'per_diem', currency = 'ILS', subject = uuidv7()): Promise<string> {
    const id = uuidv7();
    await app((c) =>
      c.query(
        `insert into ledger.projection_account (id, kind, subject_id, currency, market, opened_at) values ($1, $2, $3, $4, 'IL', $5)`,
        [id, kind, subject, currency, at],
      ),
    );
    return id;
  }
  async function entry(accountId: string, amount: bigint | number = 100n, direction = 'credit', currency = 'ILS'): Promise<string> {
    const id = uuidv7();
    await app((c) =>
      c.query(
        `insert into ledger.projection_entry (id, account_id, direction, amount_minor, currency, posted_at, recorded_at) values ($1, $2, $3, $4, $6, $5, $5)`,
        [id, accountId, direction, amount, at, currency],
      ),
    );
    return id;
  }

  async function transfer(): Promise<string> {
    const id = uuidv7();
    await db.query(
      `insert into ops.transfer (id, idempotency_key, kind, amount_minor, currency, state, market) values ($1, $2, 'p2p', 100, 'ILS', 'created', 'IL')`,
      [id, `proj-${id}`],
    );
    return id;
  }

  // TST-LED-002
  it('club_app can insert and select each projection table but never update or delete', async () => {
    const a = await account();
    const e = await entry(a);
    await app((c) =>
      c.query(`insert into ledger.projection_balance (id, account_id, balance_minor, available_minor, currency, read_at) values ($1, $2, 0, null, 'ILS', $3)`, [uuidv7(), a, at]),
    );
    const transferId = await transfer();
    await app((c) => c.query(`insert into ledger.projection_link (entry_id, transfer_id, linked_at) values ($1, $2, $3)`, [e, transferId, at]));
    for (const t of PROJECTION_TABLES) {
      const r = await app((c) => c.query(`select count(*)::int as n from ledger.${t}`));
      expect(r.rows[0]).toBeDefined();
      await expect(app((c) => c.query(`update ledger.${t} set ${t === 'projection_link' ? 'entry_id' : 'id'} = ${t === 'projection_link' ? 'entry_id' : 'id'}`))).rejects.toThrow(/permission denied/);
      await expect(app((c) => c.query(`delete from ledger.${t}`))).rejects.toThrow(/permission denied/);
      await expect(app((c) => c.query(`truncate ledger.${t}`))).rejects.toThrow(/permission denied/);
    }
  });

  it('ops.projection_cursor accepts insert and update, and refuses delete', async () => {
    const a = await account();
    await app((c) => c.query(`insert into ops.projection_cursor (account_id, listed_through, updated_at) values ($1, $2, $2)`, [a, at]));
    await app((c) => c.query(`update ops.projection_cursor set listed_through = '2026-12-12T00:00:00Z', updated_at = '2026-12-12T00:00:00Z' where account_id = $1`, [a]));
    const r = await app((c) => c.query<{ t: string }>(`select to_char(listed_through at time zone 'UTC', 'YYYY-MM-DD') as t from ops.projection_cursor where account_id = $1`, [a]));
    expect(r.rows[0]?.t).toBe('2026-12-12');
    await expect(app((c) => c.query(`delete from ops.projection_cursor where account_id = $1`, [a]))).rejects.toThrow(/permission denied/);
  });

  it('a link is written once per entry and needs an existing transfer', async () => {
    const a = await account();
    const e = await entry(a);
    const link = (entryId: string, transferId: string) =>
      app((c) => c.query(`insert into ledger.projection_link (entry_id, transfer_id, linked_at) values ($1, $2, $3)`, [entryId, transferId, at]));
    await expect(link(e, uuidv7())).rejects.toThrow(/foreign key|violates/);
    const t = await transfer();
    await link(e, t);
    await expect(link(e, await transfer())).rejects.toThrow(/duplicate key|unique/);
    const idx = await db.query<{ indexdef: string }>(`select indexdef from pg_indexes where schemaname = 'ledger' and tablename = 'projection_link'`);
    expect(idx.rows.some((r) => /\(transfer_id\)/.test(r.indexdef))).toBe(true);
  });

  // TST-LED-003
  it('two ops.external_ref rows with the same (provider, external_id) cannot both exist; the same transaction on two accounts is two keys', async () => {
    const a = await account('per_diem', 'ILS');
    const b = await account('per_diem', 'USD');
    const ea = await entry(a);
    const eb = await entry(b, 100n, 'credit', 'USD');
    const refA = `acct-a|t:c:1`;
    const refB = `acct-b|t:c:1`;
    const ins = (entityId: string, externalId: string) =>
      app((c) => c.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('projection_entry', $1, 'crowded', $2)`, [entityId, externalId]));
    await ins(ea, refA);
    await ins(eb, refB);
    await expect(ins(uuidv7(), refA)).rejects.toThrow(/duplicate key|unique/);
    const r = await db.query(`select 1 from ops.external_ref where provider = 'crowded' and external_id in ($1, $2)`, [refA, refB]);
    expect(r.rows.length).toBe(2);
  });

  // S1
  it('refuses a zero or negative amount, an unknown direction, kind or market', async () => {
    const a = await account();
    await expect(entry(a, 0n)).rejects.toThrow(/check/);
    await expect(entry(a, -5n)).rejects.toThrow(/check/);
    await expect(entry(a, 5n, 'sideways')).rejects.toThrow(/check/);
    await expect(account('nonsense')).rejects.toThrow(/check/);
    await expect(
      app((c) => c.query(`insert into ledger.projection_account (id, kind, subject_id, currency, market, opened_at) values ($1, 'home', $2, 'USD', 'XX', $3)`, [uuidv7(), uuidv7(), at])),
    ).rejects.toThrow(/check/);
    const big = 9_007_199_254_740_993n;
    const e = await entry(a, big);
    const r = await db.query<{ amount_minor: string }>(`select amount_minor::text as amount_minor from ledger.projection_entry where id = $1`, [e]);
    expect(BigInt(r.rows[0]!.amount_minor)).toBe(big);
  });

  it('refuses an entry or a balance row whose currency differs from its account', async () => {
    const a = await account('per_diem', 'ILS');
    await expect(
      app((c) => c.query(`insert into ledger.projection_entry (id, account_id, direction, amount_minor, currency, posted_at, recorded_at) values ($1, $2, 'credit', 5, 'USD', $3, $3)`, [uuidv7(), a, at])),
    ).rejects.toThrow(/foreign key|violates/);
    await expect(
      app((c) => c.query(`insert into ledger.projection_balance (id, account_id, balance_minor, available_minor, currency, read_at) values ($1, $2, 5, null, 'USD', $3)`, [uuidv7(), a, at])),
    ).rejects.toThrow(/foreign key|violates/);
    await entry(a, 5n);
  });

  // S2
  it('holds unique (kind, subject_id, currency) and lets another currency or kind share the subject', async () => {
    const subject = uuidv7();
    await account('per_diem', 'ILS', subject);
    await expect(account('per_diem', 'ILS', subject)).rejects.toThrow(/duplicate key|unique/);
    await account('per_diem', 'USD', subject);
    await account('home', 'ILS', subject);
  });

  it('an entry needs an existing account and a balance may carry a null available figure', async () => {
    await expect(entry(uuidv7())).rejects.toThrow(/foreign key|violates/);
    const a = await account();
    await app((c) => c.query(`insert into ledger.projection_balance (id, account_id, balance_minor, available_minor, currency, read_at) values ($1, $2, -5, null, 'ILS', $3)`, [uuidv7(), a, at]));
    await app((c) => c.query(`insert into ledger.projection_balance (id, account_id, balance_minor, available_minor, currency, read_at) values ($1, $2, 0, 0, 'ILS', $3)`, [uuidv7(), a, at]));
  });

  it('stores no text from the bank: no memo, title, summary, counterparty or merchant column', async () => {
    const r = await db.query<{ column_name: string }>(
      `select column_name from information_schema.columns where table_schema = 'ledger' and table_name like 'projection\\_%' and data_type = 'text' order by 1`,
    );
    // T-1446 adds projection_authorization: `mcc` (four digits) and `status` (one of four words) are both check-constrained, so neither can hold free text.
    expect(r.rows.map((x) => x.column_name)).toEqual(['direction', 'kind', 'market', 'mcc', 'status']);
  });

  // S3
  it('registers ledger.projection and ledger.projection.cardAuthorizations, off in production, owned by Zvi', () => {
    const flags = JSON.parse(readFileSync(new URL('../../../../config/flags.json', import.meta.url), 'utf8')) as { key: string; defaultProd: boolean; owner: string; gates: string; turnOnTrigger: string }[];
    for (const key of ['ledger.projection', 'ledger.projection.cardAuthorizations']) {
      const f = flags.find((x) => x.key === key);
      expect(f, key).toBeDefined();
      expect(f!.defaultProd).toBe(false);
      expect(f!.owner).toBe('Zvi');
      expect(f!.gates.length).toBeGreaterThan(0);
      expect(f!.turnOnTrigger.length).toBeGreaterThan(0);
    }
  });
});

// T-1261 on real Postgres 16, as `club_app`: identity.erase_closed_party erases a closed account's contact data, no table grants a DELETE
// for it (so the erased tables refuse a direct one, except identity.passkey whose delete grant predates this card), and the ledger
// is still insert-only. Runs only when TEST_PG_URL (owner) and TEST_PG_URL_APP (club_app) name a Postgres with every migration applied
// (the desktop handoff handoff/desktop/T-1261-account-erasure.md; CI's `postgres` job); PGlite cannot show the role checks (security
// definer, EXECUTE) as they are on a real server, so this file skips everywhere else.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { createPgDatabase, type PgDatabase } from '../pg.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;

const bytes = (n: number): Buffer => randomBytes(n);
const code = (e: unknown): string | undefined => (typeof e === 'object' && e !== null && 'code' in e ? String((e as { code: unknown }).code) : undefined);

run('T-1261 identity.erase_closed_party on Postgres 16 (club_app)', () => {
  let admin: PgDatabase;
  let app: PgDatabase;
  beforeAll(() => void ((admin = createPgDatabase(url!, { max: 2 })), (app = createPgDatabase(appUrl!, { max: 4 }))));
  afterAll(async () => {
    await app.close();
    await admin.close();
  });

  const NOW = new Date('2026-12-08T10:00:00Z');
  async function seed(status: 'closed' | 'active'): Promise<{ party: string; phoneIndex: Buffer }> {
    const party = uuidv7();
    const phoneIndex = bytes(32);
    await admin.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $3, $4, $5)`, [party, phoneIndex, bytes(40), status, NOW]);
    await admin.query(`insert into identity.member_display_name (party_id, first_name, last_initial, updated_at) values ($1, $2, $3, $4)`, [party, bytes(30), bytes(30), NOW]);
    await admin.query(`insert into identity.member_funding_details (party_id, first_name, last_name, email, updated_at) values ($1, $2, $3, $4, $5)`, [party, bytes(30), bytes(30), bytes(30), NOW]);
    await admin.query(`insert into identity.recipient_profile (party_id, category, updated_at) values ($1, 'volunteer', $2)`, [party, NOW]);
    await admin.query(`insert into identity.recipient_profile_history (id, party_id, revision, category, recorded_at) values ($1, $2, 1, 'volunteer', $3)`, [uuidv7(), party, NOW]);
    await admin.query(`insert into identity.passkey (credential_id, party_id, public_key, counter, device_id, device_name_sealed, created_at) values ($1, $2, 'pk', 0, 'd1', $3, $4)`, [`cred-${party}`, party, bytes(30), NOW]);
    await admin.query(`insert into identity.device (party_id, device_id, first_seen_at, last_seen_at, push_token_sealed) values ($1, 'd1', $2, $2, $3)`, [party, NOW, bytes(30)]);
    await admin.query(`insert into identity.session (session_id, party_id, device_id, current_refresh_hash, created_at, refresh_expires_at) values ($1, $2, 'd1', $3, $4, $5)`, [uuidv7(), party, `h-${party}`, NOW, new Date(NOW.getTime() + 86_400_000)]);
    return { party, phoneIndex };
  }
  const count = async (table: string, party: string): Promise<number> => (await admin.query<{ n: number }>(`select count(*)::int as n from identity.${table} where party_id = $1`, [party])).rows[0]!.n;
  const erase = (party: string, tombstone: Buffer, empty: Buffer) => app.query<{ erased: boolean }>('select identity.erase_closed_party($1::uuid, $2::bytea, $3::bytea) as erased', [party, tombstone, empty]);

  it('erases a closed account as club_app, keeps the profile history, and answers false the second time', async () => {
    const { party } = await seed('closed');
    const tombstone = bytes(32);
    const empty = bytes(30);
    expect((await erase(party, tombstone, empty)).rows[0]!.erased).toBe(true);
    const u = (await admin.query<{ phone_index: Buffer; phone_sealed: Buffer; erased_at: Date | null }>(`select phone_index, phone_sealed, erased_at from identity.user_account where party_id = $1`, [party])).rows[0]!;
    expect(Buffer.compare(u.phone_index, tombstone)).toBe(0);
    expect(Buffer.compare(u.phone_sealed, empty)).toBe(0);
    expect(u.erased_at).not.toBeNull();
    for (const t of ['member_display_name', 'member_funding_details', 'recipient_profile', 'passkey', 'device']) expect(await count(t, party), t).toBe(0);
    expect(await count('recipient_profile_history', party)).toBe(1);
    expect((await admin.query<{ n: number }>(`select count(*)::int as n from identity.session where party_id = $1 and revoked_at is null`, [party])).rows[0]!.n).toBe(0);
    expect((await erase(party, bytes(32), bytes(30))).rows[0]!.erased).toBe(false);
    expect(Buffer.compare((await admin.query<{ phone_index: Buffer }>(`select phone_index from identity.user_account where party_id = $1`, [party])).rows[0]!.phone_index, tombstone)).toBe(0);
  });

  it('refuses an account that is not closed and one that does not exist, changing nothing', async () => {
    const { party, phoneIndex } = await seed('active');
    await expect(erase(party, bytes(32), bytes(30))).rejects.toMatchObject({ code: 'P0001' });
    expect(Buffer.compare((await admin.query<{ phone_index: Buffer }>(`select phone_index from identity.user_account where party_id = $1`, [party])).rows[0]!.phone_index, phoneIndex)).toBe(0);
    expect(await count('member_display_name', party)).toBe(1);
    await expect(erase(uuidv7(), bytes(32), bytes(30))).rejects.toMatchObject({ code: 'P0001' });
  });

  it('a direct DELETE on each erased table is permission denied for club_app (passkey excepted, its grant predates this card)', async () => {
    const { party } = await seed('closed');
    for (const t of ['member_display_name', 'member_funding_details', 'recipient_profile', 'device', 'user_account', 'recipient_profile_history']) {
      await expect(app.query(`delete from identity.${t} where party_id = $1`, [party]), t).rejects.toSatisfy((e) => code(e) === '42501');
    }
    expect(await count('member_display_name', party)).toBe(1);
  });

  it('the ledger stays insert-only: DELETE on every ledger table is permission denied', async () => {
    const tables = (await admin.query<{ tablename: string }>(`select tablename from pg_tables where schemaname = 'ledger' order by 1`)).rows.map((r) => r.tablename);
    expect(tables.length).toBeGreaterThan(0);
    expect(tables).toContain('journal');
    for (const t of tables) await expect(app.query(`delete from ledger.${t} where false`), t).rejects.toSatisfy((e) => code(e) === '42501');
  });

  it('the function is security definer, owned by the role that owns the tables (club_migrator when it migrated), with a pinned search_path; PUBLIC cannot execute it and club_app can', async () => {
    const tableOwner = (await admin.query<{ owner: string }>(`select tableowner as owner from pg_tables where schemaname = 'identity' and tablename = 'user_account'`)).rows[0]!.owner;
    const f = (await admin.query<{ definer: boolean; owner: string; config: string[] | null; pub: boolean; app: boolean }>(
      `select p.prosecdef as definer, pg_get_userbyid(p.proowner) as owner, p.proconfig as config,
              has_function_privilege('public', p.oid, 'EXECUTE') as pub, has_function_privilege('club_app', p.oid, 'EXECUTE') as app
         from pg_proc p where p.oid = 'identity.erase_closed_party(uuid, bytea, bytea)'::regprocedure`,
    )).rows[0]!;
    expect(f).toMatchObject({ definer: true, owner: tableOwner, pub: false, app: true });
    expect(f.config).toContain('search_path=pg_catalog, identity');
  });
});

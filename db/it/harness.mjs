// Real-Postgres integration harness (T-0092). The suites in this folder need a migrated Postgres 16 (CI's `postgres` job, or the
// desktop): TEST_PG_URL names it as a superuser, and TEST_PG_URL_APP / _JIT / _READONLY name the same database as club_app,
// club_jit and club_readonly (the CI job sets throwaway passwords on those roles and builds the URLs; CI-only literals, never a
// real secret). With TEST_PG_URL unset the suites skip with a message, so `pnpm test` and a plain `pnpm db:it` stay green on a
// laptop; DB_IT_REQUIRED=1 (CI) turns that skip into a failure, so a job that lost its URL cannot pass by running nothing.
// A role without a URL is reached with SET ROLE on a superuser connection: the same privilege checks, no login needed.
import crypto from 'node:crypto';
import pg from 'pg';

export const TEST_PG_URL = process.env.TEST_PG_URL;
export const SKIP_REASON = TEST_PG_URL
  ? false
  : 'TEST_PG_URL is not set: these suites need a migrated Postgres 16 (see db/README.md, "Integration suite"). Skipped.';

if (!TEST_PG_URL && process.env.DB_IT_REQUIRED === '1') {
  throw new Error('DB_IT_REQUIRED=1 but TEST_PG_URL is not set: the integration suite must run, not skip');
}

export const ROLES = Object.freeze({ club_app: 'TEST_PG_URL_APP', club_jit: 'TEST_PG_URL_JIT', club_readonly: 'TEST_PG_URL_READONLY' });

/** A UUIDv7 (48-bit millisecond timestamp, version 7, variant 10, 74 random bits): every test works in rows of its own. */
export function uuidv7(now = Date.now()) {
  const b = crypto.randomBytes(16);
  b.writeUIntBE(now, 0, 6);
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const open = [];

/**
 * A connected client. `role` is omitted for the superuser, or one of club_app / club_jit / club_readonly: its own login when the
 * matching URL variable is set, otherwise the superuser connection after `SET ROLE`. Closed by `closeAll()` or `client.end()`.
 */
export async function connect(role) {
  if (!TEST_PG_URL) throw new Error('TEST_PG_URL is not set');
  const roleUrl = role ? process.env[ROLES[role] ?? ''] : undefined;
  if (role && !ROLES[role]) throw new Error(`unknown role ${role}`);
  const client = new pg.Client({ connectionString: roleUrl ?? TEST_PG_URL });
  await client.connect();
  if (role && !roleUrl) await client.query(`set role ${role}`);
  client.viaLogin = Boolean(roleUrl);
  open.push(client);
  return client;
}

export async function closeAll() {
  await Promise.allSettled(open.splice(0).map((c) => c.end()));
}

/** The SQLSTATE of the error a promise rejects with, or undefined when it resolves. */
export async function sqlstate(promise) {
  try {
    await promise;
    return undefined;
  } catch (e) {
    return e.code ?? `non-pg error: ${e.message}`;
  }
}

/** A ledger account (insert-only table, so tests add their own and leave them). */
export async function makeAccount(client, { type = 'wallet', currency = 'USD' } = {}) {
  const id = uuidv7();
  await client.query(
    'insert into ledger.account (id, owner_party_id, type, currency, normal_side) values ($1, $2, $3, $4, $5)',
    [id, type === 'wallet' ? uuidv7() : null, type, currency, type === 'wallet' ? 'C' : 'D'],
  );
  return id;
}

/** Posts a balanced journal on `client` inside its open transaction: postings are [accountId, amountMinor bigint]. */
export async function insertJournal(client, { id = uuidv7(), key, kind = 'load', postings = [], currency = 'USD' }) {
  await client.query(
    'insert into ledger.journal (id, idempotency_key, kind, effective_at) values ($1, $2, $3, now())',
    [id, key, kind],
  );
  for (const [accountId, amountMinor] of postings) {
    await client.query(
      'insert into ledger.posting (journal_id, account_id, currency, amount_minor) values ($1, $2, $3, $4)',
      [id, accountId, currency, amountMinor.toString()],
    );
  }
  return id;
}

/**
 * Serialises the suite files: node --test runs them as parallel processes, and a probe that alters a table (constraints.test.mjs)
 * must not interleave with the lock-ordered transactions of races.test.mjs. A session advisory lock on a connection of its own;
 * released when `closeAll()` ends it.
 */
export async function lockSuite() {
  const client = await connect();
  await client.query('select pg_advisory_lock(920092)');
}

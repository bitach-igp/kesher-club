// TST-DB-RACE on a real Postgres (T-0092): the races PGlite cannot show, because PGlite is one connection. Real connections as
// club_app (its own login in CI, SET ROLE locally; see harness.mjs) insert the same idempotency key at once, and debit one wallet
// at once. Each test works in rows of its own (uuidv7 ids, unique keys) and none depends on another. Needs TEST_PG_URL; skipped
// without it. The wallet race follows PostgresLedger.postNoOverdraft (apps/api/src/ledger/post.ts: advisory lock per debited
// wallet, replay check, balance check, journal, postings, ops.account_balance upsert in account order) statement for statement
// in SQL, because this folder is plain node and cannot import the TypeScript; the vitest suite
// apps/api/src/ledger/balance-lock.pg.test.ts drives the real class on the same database in the same CI job.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { SKIP_REASON, connect, closeAll, lockSuite, makeAccount, insertJournal, sqlstate, uuidv7 } from './harness.mjs';

const scalar = async (c, sql, params = []) => (await c.query(sql, params)).rows[0].v;

/** Resolves once `pid`'s backend is waiting for a lock (as seen from `admin`), so the race is two connections really contending. */
async function waitingOnLock(admin, pid) {
  for (let i = 0; i < 200; i += 1) {
    if ((await scalar(admin, "select wait_event_type = 'Lock' as v from pg_stat_activity where pid = $1", [pid])) === true) return;
    await sleep(25);
  }
  assert.fail(`backend ${pid} never waited for a lock`);
}

/** A barrier for n parties: every `await gate.wait()` returns once all n have arrived. */
function barrier(n) {
  let arrived = 0;
  let release;
  const open = new Promise((r) => { release = r; });
  return { wait: () => { arrived += 1; if (arrived === n) release(); return open; } };
}

describe('two-connection races (real Postgres)', { skip: SKIP_REASON }, () => {
  let admin;
  before(async () => {
    await lockSuite();
    admin = await connect();
  });
  after(closeAll);

  const pid = async (c) => scalar(c, 'select pg_backend_pid() as v');

  test('ledger.journal: two connections insert one idempotency_key; the second blocks, gets 23505 and leaves no posting', async () => {
    const [a, b] = [await connect('club_app'), await connect('club_app')];
    const [wallet, partner] = [await makeAccount(admin), await makeAccount(admin, { type: 'partner_settlement' })];
    const key = `it-race-journal-${uuidv7()}`;
    const [idA, idB] = [uuidv7(), uuidv7()];
    await a.query('begin');
    await insertJournal(a, { id: idA, key, postings: [[partner, 500n], [wallet, -500n]] });
    await b.query('begin');
    const pidB = await pid(b);
    const loser = sqlstate(insertJournal(b, { id: idB, key, postings: [[partner, 500n], [wallet, -500n]] }));
    await waitingOnLock(admin, pidB);
    await a.query('commit');
    assert.equal(await loser, '23505', 'the second insert of the key is a unique violation once the first commits');
    await b.query('rollback');
    assert.equal(await scalar(admin, 'select count(*)::int as v from ledger.journal where idempotency_key = $1', [key]), 1);
    assert.equal(await scalar(admin, 'select id::text as v from ledger.journal where idempotency_key = $1', [key]), idA);
    assert.equal(await scalar(admin, 'select count(*)::int as v from ledger.posting where journal_id = $1', [idB]), 0, 'no posting of the loser');
    assert.equal(await scalar(admin, 'select count(*)::int as v from ledger.posting where journal_id = $1', [idA]), 2, 'the winner keeps both postings');
    assert.equal(await scalar(admin, 'select sum(amount_minor)::text as v from ledger.posting where journal_id = $1', [idA]), '0');
  });

  test('ledger.journal: 20 rounds of two whole transactions started together: exactly one commits per round, never a stray posting', async () => {
    const [a, b] = [await connect('club_app'), await connect('club_app')];
    const [wallet, partner] = [await makeAccount(admin), await makeAccount(admin, { type: 'partner_settlement' })];
    const winners = { a: 0, b: 0 };
    for (let round = 0; round < 20; round += 1) {
      const key = `it-race-journal-${uuidv7()}`;
      const ids = { a: uuidv7(), b: uuidv7() };
      const gate = barrier(2);
      const run = async (c, who) => {
        await gate.wait();
        await c.query('begin');
        try {
          await insertJournal(c, { id: ids[who], key, postings: [[partner, 100n], [wallet, -100n]] });
          await c.query('commit');
          return 'committed';
        } catch (e) {
          await c.query('rollback');
          throw e;
        }
      };
      const [ra, rb] = await Promise.allSettled([run(a, 'a'), run(b, 'b')]);
      const committed = [ra, rb].filter((r) => r.status === 'fulfilled');
      const refused = [ra, rb].filter((r) => r.status === 'rejected');
      assert.equal(committed.length, 1, `round ${round}: exactly one commit`);
      assert.equal(refused[0].reason.code, '23505', `round ${round}: the other is a unique violation`);
      const winner = ra.status === 'fulfilled' ? 'a' : 'b';
      winners[winner] += 1;
      const loserId = ids[winner === 'a' ? 'b' : 'a'];
      assert.equal(await scalar(admin, 'select count(*)::int as v from ledger.journal where idempotency_key = $1', [key]), 1);
      assert.equal(await scalar(admin, 'select count(*)::int as v from ledger.posting where journal_id = $1', [loserId]), 0, `round ${round}: no posting of the loser`);
      assert.equal(await scalar(admin, 'select count(*)::int as v from ledger.posting where journal_id = $1', [ids[winner]]), 2);
    }
  });

  const transferSql = 'insert into ops.transfer (id, idempotency_key, kind, amount_minor, currency, state, market) values ($1, $2, $3, $4, $5, $6, $7)';
  const insertTransfer = (c, id, key) => c.query(transferSql, [id, key, 'p2p', '100', 'USD', 'created', 'IL']);

  test('ops.transfer: two connections insert one idempotency_key; the second blocks, gets 23505 and leaves no row', async () => {
    const [a, b] = [await connect('club_app'), await connect('club_app')];
    const key = `it-race-transfer-${uuidv7()}`;
    const [idA, idB] = [uuidv7(), uuidv7()];
    await a.query('begin');
    await insertTransfer(a, idA, key);
    await b.query('begin');
    const pidB = await pid(b);
    const loser = sqlstate(insertTransfer(b, idB, key));
    await waitingOnLock(admin, pidB);
    await a.query('commit');
    assert.equal(await loser, '23505');
    await b.query('rollback');
    assert.equal(await scalar(admin, 'select count(*)::int as v from ops.transfer where idempotency_key = $1', [key]), 1);
    assert.equal(await scalar(admin, 'select count(*)::int as v from ops.transfer where id = $1', [idB]), 0);
    assert.equal(await scalar(admin, 'select id::text as v from ops.transfer where idempotency_key = $1', [key]), idA);
  });

  test('ops.transfer: 20 rounds of two inserts started together: exactly one row per key, the other 23505', async () => {
    const [a, b] = [await connect('club_app'), await connect('club_app')];
    for (let round = 0; round < 20; round += 1) {
      const key = `it-race-transfer-${uuidv7()}`;
      const gate = barrier(2);
      const run = async (c) => { await gate.wait(); await insertTransfer(c, uuidv7(), key); };
      const results = await Promise.allSettled([run(a), run(b)]);
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, `round ${round}: exactly one insert`);
      assert.equal(results.find((r) => r.status === 'rejected').reason.code, '23505');
      assert.equal(await scalar(admin, 'select count(*)::int as v from ops.transfer where idempotency_key = $1', [key]), 1);
    }
  });

  // post(): PostgresLedger.postNoOverdraft in SQL. Positive amount = debit; a wallet is credit-normal, so its balance is <= 0 and a
  // debit of d is refused when balance + d > 0. `lock: false` is the control: the same check and writes without the advisory lock.
  async function postNoOverdraft(c, { key, wallet, other, minor, lock = true, afterCheck = async () => {} }) {
    await c.query('begin');
    try {
      if (lock) await c.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`wallet:${wallet}`]);
      const replay = await scalar(c, 'select count(*)::int as v from ledger.journal where idempotency_key = $1', [key]);
      if (replay > 0) { await c.query('rollback'); return 'replayed'; }
      const balance = BigInt(await scalar(c, 'select coalesce((select balance_minor from ops.account_balance where account_id = $1), 0)::text as v', [wallet]));
      if (balance + minor > 0n) { await c.query('rollback'); return 'INSUFFICIENT_FUNDS'; }
      await afterCheck();
      const id = await insertJournal(c, { key, kind: 'p2p', postings: [[wallet, minor], [other, -minor]] });
      for (const [account, amount] of [[wallet, minor], [other, -minor]].sort((x, y) => (x[0] < y[0] ? -1 : 1))) {
        await c.query(
          `insert into ops.account_balance (account_id, balance_minor, last_posting_id, version)
           values ($1, $2, (select max(id) from ledger.posting where account_id = $1), 1)
           on conflict (account_id) do update set balance_minor = ops.account_balance.balance_minor + excluded.balance_minor,
             last_posting_id = excluded.last_posting_id, version = ops.account_balance.version + 1`,
          [account, amount.toString()],
        );
      }
      await c.query('commit');
      return id;
    } catch (e) {
      await c.query('rollback');
      throw e;
    }
  }

  /** A wallet funded with `minor` from a partner account, with its balance row, and a second wallet to pay. */
  async function fundedWallet(minor) {
    const [wallet, other, partner] = [await makeAccount(admin), await makeAccount(admin), await makeAccount(admin, { type: 'partner_settlement' })];
    await admin.query('begin');
    await insertJournal(admin, { key: `it-fund-${wallet}`, postings: [[partner, minor], [wallet, -minor]] });
    await admin.query('insert into ops.account_balance (account_id, balance_minor, last_posting_id, version) values ($1, $2, 0, 1), ($3, $4, 0, 1)', [wallet, (-minor).toString(), partner, minor.toString()]);
    await admin.query('commit');
    return { wallet, other };
  }
  const ledgerBalance = (wallet) => scalar(admin, 'select coalesce(sum(amount_minor), 0)::text as v from ledger.posting where account_id = $1', [wallet]).then(BigInt);
  const cachedBalance = (wallet) => scalar(admin, 'select balance_minor::text as v from ops.account_balance where account_id = $1', [wallet]).then(BigInt);

  test('wallet: two connections debit the whole balance at once; exactly one posts, the other is refused, the wallet ends at zero', async () => {
    const { wallet, other } = await fundedWallet(10_000n);
    const [a, b] = [await connect('club_app'), await connect('club_app')];
    const gate = barrier(2);
    const go = async (c, who) => { await gate.wait(); return postNoOverdraft(c, { key: `it-wallet-${who}-${wallet}`, wallet, other, minor: 10_000n }); };
    const results = await Promise.all([go(a, 'a'), go(b, 'b')]);
    assert.equal(results.filter((r) => r !== 'INSUFFICIENT_FUNDS').length, 1, `one journal id and one refusal, got ${results.join(', ')}`);
    assert.equal(results.filter((r) => r === 'INSUFFICIENT_FUNDS').length, 1);
    assert.equal(await ledgerBalance(wallet), 0n, 'the postings of the wallet sum to zero: funded 10,000 and debited 10,000 once');
    assert.equal(await cachedBalance(wallet), 0n, 'and so does ops.account_balance');
    assert.equal(await ledgerBalance(other), -10_000n);
  });

  test('wallet: twelve connections debit 1,000 each against 10,000; exactly ten post and the wallet ends at exactly zero, never below', async () => {
    const { wallet, other } = await fundedWallet(10_000n);
    const clients = await Promise.all(Array.from({ length: 12 }, () => connect('club_app')));
    const gate = barrier(clients.length);
    const results = await Promise.all(clients.map(async (c, i) => { await gate.wait(); return postNoOverdraft(c, { key: `it-wallet-${i}-${wallet}`, wallet, other, minor: 1_000n }); }));
    assert.equal(results.filter((r) => r !== 'INSUFFICIENT_FUNDS').length, 10, results.join(', '));
    assert.equal(await ledgerBalance(wallet), 0n);
    assert.equal(await cachedBalance(wallet), 0n);
  });

  test('wallet: the same key from two connections at once posts once and both callers get the one journal or a replay', async () => {
    const { wallet, other } = await fundedWallet(10_000n);
    const [a, b] = [await connect('club_app'), await connect('club_app')];
    const gate = barrier(2);
    const key = `it-wallet-same-${wallet}`;
    const go = async (c) => { await gate.wait(); return postNoOverdraft(c, { key, wallet, other, minor: 4_000n }); };
    const results = await Promise.all([go(a), go(b)]);
    assert.equal(results.filter((r) => r === 'replayed').length, 1, `one posts, one is answered as a replay: ${results.join(', ')}`);
    assert.equal(await scalar(admin, 'select count(*)::int as v from ledger.journal where idempotency_key = $1', [key]), 1);
    assert.equal(await ledgerBalance(wallet), -6_000n);
  });

  test('control: the same check and writes without the advisory lock overdraw the wallet (the race is real, so the tests above can fail)', async () => {
    const { wallet, other } = await fundedWallet(10_000n);
    const [a, b] = [await connect('club_app'), await connect('club_app')];
    const checked = barrier(2);
    const go = (c, who) => postNoOverdraft(c, { key: `it-nolock-${who}-${wallet}`, wallet, other, minor: 10_000n, lock: false, afterCheck: () => checked.wait() });
    const results = await Promise.all([go(a, 'a'), go(b, 'b')]);
    assert.equal(results.filter((r) => r !== 'INSUFFICIENT_FUNDS').length, 2, 'both passed the unlocked check');
    assert.equal(await ledgerBalance(wallet), 10_000n, 'the wallet is overdrawn by a whole balance');
  });
});

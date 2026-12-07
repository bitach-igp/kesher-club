// TST-LED-INS on a real Postgres (T-0092; constitution art. 3, db/roles.sql header): ledger.* is insert-only for every service
// role, and nothing is granted to PUBLIC. Needs TEST_PG_URL (see harness.mjs); skipped without it.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { SKIP_REASON, connect, closeAll, lockSuite } from './harness.mjs';

describe('ledger grants and PUBLIC (real Postgres)', { skip: SKIP_REASON }, () => {
  let admin;
  let tables = [];
  const firstColumn = {};

  before(async () => {
    // Serialised with the other suite files: constraints.test.mjs holds AccessExclusive locks for seconds, and club_jit has
    // lock_timeout = 50ms (db/roles.sql), so without the lock a denial could surface as 55P03 instead of 42501.
    await lockSuite();
    admin = await connect();
    tables = (await admin.query("select table_name from information_schema.tables where table_schema = 'ledger' and table_type = 'BASE TABLE' order by 1")).rows.map((r) => r.table_name);
    for (const t of tables) {
      firstColumn[t] = (await admin.query("select column_name from information_schema.columns where table_schema = 'ledger' and table_name = $1 and is_identity = 'NO' and is_generated = 'NEVER' order by ordinal_position limit 1", [t])).rows[0].column_name;
    }
  });
  after(closeAll);

  test('the suite sees the ledger tables (a schema that lost them must not pass vacuously)', () => {
    for (const t of ['account', 'journal', 'posting']) assert.ok(tables.includes(t), `ledger.${t} exists, got ${tables.join(', ')}`);
  });

  for (const role of ['club_app', 'club_jit', 'club_readonly']) {
    test(`${role}: UPDATE, DELETE and TRUNCATE on every ledger.* table answer permission denied (42501)`, async () => {
      const c = await connect(role);
      assert.equal((await c.query('select current_user as u')).rows[0].u, role);
      // Without USAGE on the schema every statement would answer 42501 for a different reason; the message names the table.
      const reachable = (await c.query("select has_schema_privilege('ledger', 'USAGE') as u")).rows[0].u;
      if (role !== 'club_readonly') assert.equal(reachable, true, `${role} has USAGE on schema ledger, so the denial below is the table's`);
      for (const t of tables) {
        const col = firstColumn[t];
        for (const sql of [`update ledger.${t} set ${col} = ${col}`, `delete from ledger.${t}`, `truncate ledger.${t}`]) {
          // READ WRITE: club_readonly sessions default to read-only transactions, which would answer 25006 before the privilege check.
          await c.query('begin read write');
          await assert.rejects(c.query(sql), (e) => {
            assert.equal(e.code, '42501', `${role}: ${sql} -> ${e.code} ${e.message}`);
            if (reachable) assert.match(e.message, new RegExp(`permission denied for table ${t}`), `${role}: ${sql} is denied on the table`);
            return true;
          });
          await c.query('rollback');
        }
      }
    });
  }

  test('the service roles can insert into the ledger (the denials above are not a role that cannot reach it)', async () => {
    for (const [role, table] of [['club_app', 'journal'], ['club_app', 'posting'], ['club_app', 'account'], ['club_jit', 'journal'], ['club_jit', 'posting']]) {
      const ok = (await admin.query('select has_table_privilege($1, $2, $3) as ok', [role, `ledger.${table}`, 'INSERT'])).rows[0].ok;
      assert.equal(ok, true, `${role} may INSERT into ledger.${table}`);
    }
  });

  test('information_schema.role_table_grants lists no UPDATE, DELETE or TRUNCATE on ledger.* for any role but the table owner', async () => {
    const r = await admin.query(
      `select g.grantee, g.table_name, g.privilege_type
         from information_schema.role_table_grants g
         join pg_tables t on t.schemaname = g.table_schema and t.tablename = g.table_name
        where g.table_schema = 'ledger' and g.privilege_type in ('UPDATE', 'DELETE', 'TRUNCATE') and g.grantee <> t.tableowner
        order by 1, 2, 3`,
    );
    assert.deepEqual(r.rows, [], `unexpected grants: ${JSON.stringify(r.rows)}`);
    // The owner is the migration role (club_migrator in production, the applying superuser in CI): never a service role.
    const owners = (await admin.query("select distinct tableowner from pg_tables where schemaname = 'ledger'")).rows.map((x) => x.tableowner);
    assert.ok(!owners.some((o) => ['club_app', 'club_jit', 'club_readonly'].includes(o)), `ledger tables owned by ${owners.join(', ')}`);
  });

  test('no column-level UPDATE grant on ledger.* for any role but the table owner (role_table_grants does not show those)', async () => {
    const r = await admin.query(
      `select g.grantee, g.table_name, g.column_name
         from information_schema.column_privileges g
         join pg_tables t on t.schemaname = g.table_schema and t.tablename = g.table_name
        where g.table_schema = 'ledger' and g.privilege_type = 'UPDATE' and g.grantee <> t.tableowner
        order by 1, 2, 3`,
    );
    assert.deepEqual(r.rows, [], `unexpected column grants: ${JSON.stringify(r.rows)}`);
  });

  test('nothing in any schema is granted to PUBLIC (relations, sequences, schemas, types, the database)', async () => {
    // Functions have their own test below: PostgreSQL gives PUBLIC EXECUTE on every new function, so they need an allowlist.
    const q = async (sql) => (await admin.query(sql)).rows.map((r) => r.what);
    const system = "('pg_catalog', 'information_schema', 'pg_toast')";
    const found = [
      ...(await q(`select n.nspname || '.' || c.relname || ' (' || a.privilege_type || ')' as what from pg_class c join pg_namespace n on n.oid = c.relnamespace, aclexplode(c.relacl) a where a.grantee = 0 and n.nspname not in ${system} and n.nspname not like 'pg_temp%' and n.nspname not like 'pg_toast%'`)),
      ...(await q(`select 'schema ' || n.nspname || ' (' || a.privilege_type || ')' as what from pg_namespace n, aclexplode(n.nspacl) a where a.grantee = 0 and n.nspname not in ${system}`)),
      ...(await q(`select 'type ' || n.nspname || '.' || t.typname || ' (' || a.privilege_type || ')' as what from pg_type t join pg_namespace n on n.oid = t.typnamespace, aclexplode(t.typacl) a where a.grantee = 0 and n.nspname not in ${system}`)),
      ...(await q(`select 'database ' || d.datname || ' (' || a.privilege_type || ')' as what from pg_database d, aclexplode(d.datacl) a where a.grantee = 0 and d.datname = current_database()`)),
      ...(await q(`select table_schema || '.' || table_name || ' (' || privilege_type || ')' as what from information_schema.role_table_grants where grantee = 'PUBLIC' and table_schema not in ${system}`)),
    ];
    assert.deepEqual(found, [], `granted to PUBLIC: ${found.join(', ')}`);
  });

  // Functions: PUBLIC holds EXECUTE on any function whose ACL was never revoked (the default), and `grant execute ... to club_app`
  // writes `=X` into proacl explicitly. Every such function must be on this allowlist, and a SECURITY DEFINER one fails always.
  // A follow-up card should add `alter default privileges ... revoke execute on functions from public` (db/roles.sql), after which
  // the allowlist can be emptied; changing roles.sql or a migration is out of scope for T-0092.
  const PUBLIC_EXECUTE_ALLOWLIST = new Set([
    'org.balance_band', // immutable SQL, reads no tables, not SECURITY DEFINER
  ]);

  test('no function is executable by PUBLIC unless allowlisted, and a SECURITY DEFINER one never is', async () => {
    const r = await admin.query(
      `select n.nspname || '.' || p.proname as name, p.prosecdef, p.prorettype = 'trigger'::regtype as is_trigger
         from pg_proc p
         join pg_namespace n on n.oid = p.pronamespace
        where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast') and n.nspname not like 'pg_temp%'
          and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
          and has_function_privilege('public', p.oid, 'EXECUTE')
        order by 1`,
    );
    const definer = r.rows.filter((f) => f.prosecdef).map((f) => f.name);
    assert.deepEqual(definer, [], `SECURITY DEFINER functions executable by PUBLIC: ${definer.join(', ')}`);
    // A trigger function cannot be called from SQL ("trigger functions can only be called as triggers"), so PUBLIC's default
    // EXECUTE on one grants nothing; it is not an allowlist matter. Every other function must be listed.
    const unlisted = r.rows.filter((f) => !f.is_trigger && !PUBLIC_EXECUTE_ALLOWLIST.has(f.name)).map((f) => f.name);
    assert.deepEqual(unlisted, [], `functions executable by PUBLIC and not on the allowlist: ${unlisted.join(', ')}`);
    for (const name of PUBLIC_EXECUTE_ALLOWLIST) assert.ok(r.rows.some((f) => f.name === name), `${name} is allowlisted but not PUBLIC-executable any more: remove it from the allowlist`);
  });
});

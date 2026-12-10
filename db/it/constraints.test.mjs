// TST-DB-NV on a real Postgres (T-0092): every constraint a migration added NOT VALID exists and is enforced on a new row.
// NOT VALID skips only the scan of existing rows, so a violating INSERT must still fail (23514 for a CHECK, 23503 for a foreign
// key) and name that constraint. The list is read from db/migrations/**/*.sql (`not valid`), in apply order, never hand-kept: a
// new NOT VALID constraint is covered by this file without editing it, and one a later migration dropped is reported by name
// (a diagnostic, not a failure; a constraint that is neither in the database nor dropped by a migration fails). Each probe runs in
// a transaction that is rolled back, so nothing is left behind. Needs TEST_PG_URL (see harness.mjs); skipped without it.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCHEMA_ORDER } from '../migrate.mjs';
import { SKIP_REASON, connect, closeAll, lockSuite, uuidv7 } from './harness.mjs';

/** `ops.case` as a quoted identifier pair for SQL (`case` is a keyword). */
const quoted = (qualified) => qualified.split('.').map((x) => `"${x}"`).join('.');

const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../migrations');

/** SQL text without `--` line comments and block comments (string literals in migrations never hold either). */
export function stripComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, '');
}

/**
 * The constraint events of one migration file, in order: { op: 'add', table, name, notValid } or { op: 'drop', table, name }.
 * `table` is as written (schema-qualified in every migration so far); `fallbackSchema` is the directory's schema otherwise.
 */
export function constraintEvents(sql, fallbackSchema, file = '') {
  const events = [];
  const text = stripComments(sql);
  const alter = /alter\s+table\s+(?:only\s+)?(?:if\s+exists\s+)?([\w."]+)\s+([^;]*);/gi;
  for (const m of text.matchAll(alter)) {
    const parts = m[1].replace(/"/g, '').split('.');
    const qualified = parts.length > 1 ? parts.join('.') : `${fallbackSchema}.${parts[0]}`;
    const body = m[2];
    for (const d of body.matchAll(/drop\s+constraint\s+(?:if\s+exists\s+)?"?(\w+)"?/gi)) events.push({ op: 'drop', table: qualified, name: d[1], file });
    // One ADD CONSTRAINT per clause: split on a comma that precedes the next `add constraint`.
    for (const clause of body.split(/,\s*(?=add\s+constraint\b)/i)) {
      const a = /^\s*add\s+constraint\s+"?(\w+)"?\s+([\s\S]*)$/i.exec(clause);
      if (a) events.push({ op: 'add', table: qualified, name: a[1], notValid: /\bnot\s+valid\s*$/i.test(a[2].trim()), file });
    }
  }
  return events;
}

/** Every migration file in apply order (SCHEMA_ORDER, then file name), as [schema, file, text]. */
function migrationFiles() {
  const out = [];
  for (const schema of SCHEMA_ORDER) {
    const dir = path.join(MIGRATIONS, schema);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) out.push([schema, `${schema}/${f}`, fs.readFileSync(path.join(dir, f), 'utf8')]);
  }
  return out;
}

/** The constraints a migration added NOT VALID and that no later migration dropped: { table, name, file }; plus the dropped ones. */
export function notValidConstraints(files = migrationFiles()) {
  const last = new Map();
  const everNotValid = new Map();
  for (const [schema, file, sql] of files) {
    for (const e of constraintEvents(sql, schema, file)) {
      const key = `${e.table}.${e.name}`;
      last.set(key, e);
      if (e.op === 'add' && e.notValid) everNotValid.set(key, e);
    }
  }
  const live = [];
  const dropped = [];
  for (const [key, first] of everNotValid) {
    const end = last.get(key);
    if (end.op === 'drop') dropped.push({ table: first.table, name: first.name, file: first.file, droppedIn: end.file });
    else live.push({ table: end.table, name: end.name, file: end.file });
  }
  return { live, dropped };
}

// A value Postgres accepts for a column of this type, as text for a `$n::type` cast.
function okValue(col, enums) {
  if (col.typtype === 'e') return enums.get(col.atttypid)?.[0];
  if (col.typcategory === 'A') return '{}';
  switch (col.typname) {
    case 'uuid': return uuidv7();
    case 'int2': case 'int4': case 'int8': case 'numeric': return '1';
    case 'bool': return 'true';
    case 'date': return '2026-01-01';
    case 'timestamptz': case 'timestamp': return '2026-01-01T00:00:00Z';
    case 'time': case 'timetz': return '00:00:00';
    case 'jsonb': case 'json': return '{}';
    case 'bytea': return '\\x00';
    case 'interval': return '1 day';
    case 'inet': return '10.0.0.1';
    default: return 'x';
  }
}

// Values that break a check on a column of this type, tried in turn.
function breakingValues(col) {
  if (col.typtype === 'e') return [];
  if (col.typcategory === 'A') return ['{"~"}'];
  switch (col.typname) {
    case 'uuid': return [uuidv7()];
    case 'int2': return ['-1', '0', '32766'];
    case 'int4': return ['-1', '0', '2147483646'];
    case 'int8': case 'numeric': return ['-1', '0', '9223372036854775806'];
    case 'bool': return ['true', 'false'];
    case 'jsonb': case 'json': return ['[]', '"x"', '1'];
    case 'timestamptz': case 'timestamp': return ['1970-01-01T00:00:00Z'];
    case 'text': case 'varchar': case 'bpchar': case 'citext': return ['~not-allowed~', '', 'ZZ'];
    default: return [];
  }
}

describe('NOT VALID constraints are present and enforced (real Postgres)', { skip: SKIP_REASON }, () => {
  let admin;
  before(async () => {
    await lockSuite();
    admin = await connect();
  });
  after(closeAll);

  const { live, dropped } = notValidConstraints();

  test('the parser finds the NOT VALID constraints, and misses none the database still holds unvalidated', async (t) => {
    assert.ok(live.length >= 10, `${live.length} NOT VALID constraints parsed out of db/migrations`);
    for (const d of dropped) t.diagnostic(`${d.table}.${d.name} was added NOT VALID in ${d.file} and dropped in ${d.droppedIn}`);
    const r = await admin.query("select conrelid::regclass::text as tbl, conname from pg_constraint where not convalidated and contype in ('c', 'f') order by 1, 2");
    const known = new Set(live.map((c) => `${c.table}.${c.name}`));
    const missed = r.rows.map((x) => `${x.tbl.replace(/"/g, "")}.${x.conname}`).filter((k) => !known.has(k));
    assert.deepEqual(missed, [], 'unvalidated constraints in the database that no migration file adds with `not valid` (parser gap)');
  });

  for (const c of live) {
    test(`${c.table}.${c.name} exists and refuses a violating row (${c.file})`, async () => {
      const found = await admin.query(
        "select oid, contype, conkey, pg_get_constraintdef(oid) as def, convalidated from pg_constraint where conrelid = to_regclass($1) and conname = $2",
        [quoted(c.table), c.name],
      );
      assert.equal(found.rowCount, 1, `${c.table}.${c.name} (added NOT VALID in ${c.file}) is missing from pg_constraint and no later migration drops it`);
      const con = found.rows[0];
      assert.ok(['c', 'f'].includes(con.contype), `${c.name} is a CHECK or FOREIGN KEY`);
      const result = await probe(admin, c, con);
      assert.equal(result.code, con.contype === 'c' ? '23514' : '23503', `${c.table}.${c.name}: ${result.detail}`);
      assert.equal(result.constraint, c.name, `the refusal names ${c.name}`);
    });
  }
});

/**
 * Inserts a row that violates `con` inside a rolled-back transaction and returns the error's { code, constraint, detail }.
 * To prove the target and nothing else, the transaction first drops every other CHECK and FOREIGN KEY of the table and switches
 * its user triggers off (all undone by the rollback), so the row needs no parent rows and satisfies no other rule: NOT NULL
 * columns without a default get a type-appropriate value, and the target's columns get values that break it.
 */
async function probe(admin, c, con) {
  const table = quoted(c.table);
  const cols = (await admin.query(
    `select a.attnum, a.attname, a.atttypid, format_type(a.atttypid, a.atttypmod) as ft, t.typname, t.typtype, t.typcategory,
            a.attnotnull and not a.atthasdef and a.attidentity = '' and a.attgenerated = '' as required
       from pg_attribute a join pg_type t on t.oid = a.atttypid
      where a.attrelid = to_regclass($1) and a.attnum > 0 and not a.attisdropped order by a.attnum`,
    [table],
  )).rows;
  const byNum = new Map(cols.map((x) => [x.attnum, x]));
  const enums = new Map();
  for (const col of cols.filter((x) => x.typtype === 'e')) {
    enums.set(col.atttypid, (await admin.query('select enumlabel from pg_enum where enumtypid = $1 order by enumsortorder', [col.atttypid])).rows.map((x) => x.enumlabel));
  }
  const targets = con.conkey.map((n) => byNum.get(n));
  const base = new Map(cols.filter((x) => x.required).map((x) => [x.attname, okValue(x, enums)]));
  const isCheck = con.contype === 'c';

  const attempt = async (row) => {
    const names = [...row.keys()];
    const sql = names.length
      ? `insert into ${table} (${names.map((n) => `"${n}"`).join(', ')}) values (${names.map((n, i) => `$${i + 1}::${cols.find((x) => x.attname === n).ft}`).join(', ')})`
      : `insert into ${table} default values`;
    await admin.query('savepoint probe');
    try {
      await admin.query(sql, names.map((n) => row.get(n)));
      return { code: undefined, detail: 'the violating row was accepted' };
    } catch (e) {
      return { code: e.code, constraint: e.constraint, detail: `${e.code} ${e.message}`, column: e.column };
    } finally {
      await admin.query('rollback to savepoint probe');
    }
  };

  await admin.query('begin');
  try {
    await admin.query("set local lock_timeout = '20s'");
    const others = (await admin.query("select conname from pg_constraint where conrelid = to_regclass($1) and contype in ('c', 'f') and conname <> $2", [table, c.name])).rows;
    for (const o of others) await admin.query(`alter table ${table} drop constraint "${o.conname}"`);
    await admin.query(`alter table ${table} disable trigger user`);
    const candidates = [];
    const sets = Math.max(1, ...targets.map((x) => breakingValues(x).length));
    for (let k = 0; k < sets; k += 1) candidates.push(new Map(targets.map((x) => [x.attname, pick(x, k, isCheck, enums)])));
    for (const x of targets) for (let k = 0; k < sets; k += 1) candidates.push(new Map([[x.attname, pick(x, k, isCheck, enums)]]));
    // A check that only bites on one value (`status <> 'verified' or ...`) is broken by none of the generic values: also try each text
    // literal the definition names, alone in each text target column (T-1218's qualification_verified_has_evidence needs status = 'verified').
    const literals = [...String(con.def).matchAll(/'((?:[^']|'')*)'::(?:text|character varying)/g)].map((m) => m[1].replace(/''/g, "'"));
    for (const x of targets.filter((t) => ['text', 'varchar', 'bpchar'].includes(t.typname))) for (const lit of literals) candidates.push(new Map([[x.attname, lit]]));
    let last = { detail: 'no candidate row was tried' };
    for (const cand of candidates) {
      const row = new Map([...base, ...cand]);
      for (let i = 0; i < 20; i += 1) {
        const r = await attempt(row);
        last = r;
        if (r.constraint === c.name) return r;
        if (r.code === undefined) break; // accepted: this candidate does not break it, try the next
        if (r.code === '23502' && r.column) row.set(r.column, okValue(cols.find((x) => x.attname === r.column), enums));
        else break;
      }
    }
    return last;
  } finally {
    await admin.query('rollback');
  }
}

// The value a target column takes for candidate k: a breaking value for a CHECK, one that has no parent row for a foreign key.
function pick(col, k, isCheck, enums) {
  if (!isCheck) {
    if (col.typname === 'uuid') return uuidv7();
    if (['int2', 'int4', 'int8', 'numeric'].includes(col.typname)) return '2000000';
    return `no-parent-${uuidv7()}`;
  }
  const vals = breakingValues(col);
  return vals.length ? vals[k % vals.length] : okValue(col, enums);
}

describe('the NOT VALID list is read from the migration files (no database needed)', () => {
  test('a constraint added NOT VALID is listed, comments are ignored, quoted names are handled', () => {
    const { live, dropped } = notValidConstraints([
      ['ledger', 'ledger/0001.sql', '-- alter table ops.nope add constraint nope check (true) not valid;\nalter table ops."case" add constraint c1\n  check (x > 0) not valid;\nalter table ops.t add constraint c2 check (y > 0);\n'],
    ]);
    assert.deepEqual(live, [{ table: 'ops.case', name: 'c1', file: 'ledger/0001.sql' }]);
    assert.deepEqual(dropped, []);
  });

  test('one dropped by a later migration is reported by name, and one re-added later counts once, in its latest form', () => {
    const { live, dropped } = notValidConstraints([
      ['ledger', 'ledger/0001.sql', 'alter table ops.a add constraint k1 check (x > 0) not valid;\nalter table ops.a add constraint k2 check (x > 1) not valid;\n'],
      ['ledger', 'ledger/0002.sql', 'alter table ops.a drop constraint k1;\nalter table ops.a drop constraint if exists k2, add constraint k2 check (x > 2) not valid;\n'],
    ]);
    assert.deepEqual(dropped, [{ table: 'ops.a', name: 'k1', file: 'ledger/0001.sql', droppedIn: 'ledger/0002.sql' }]);
    assert.deepEqual(live.map((c) => `${c.name}@${c.file}`), ['k2@ledger/0002.sql']);
  });

  test('an unqualified table takes the schema of its directory; the real migrations list at least the known set', () => {
    assert.deepEqual(constraintEvents('alter table t add constraint c check (true) not valid;', 'org').map((e) => `${e.table}.${e.name}:${e.notValid}`), ['org.t.c:true']);
    const names = notValidConstraints().live.map((c) => c.name);
    for (const n of ['transfer_market', 'addon_order_market', 'fee_item_batch_fk']) assert.ok(names.includes(n), n);
  });
});

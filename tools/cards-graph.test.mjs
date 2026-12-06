// The card graph (tools/cards/graph.mjs): which cards are ready and which may run side by side.
// Fixture cards are written to a temp directory; nothing here reads the real specs/tasks.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyse, doneFromLog, filesOverlap, loadCards, parseCard } from './cards/graph.mjs';

const GRAPH = fileURLToPath(new URL('./cards/graph.mjs', import.meta.url));

function card(id, { head = '[P] [API]', req = '— (enabling)', status = 'open (sliced)', files = 'a.ts' } = {}) {
  const lines = [`# ${id} ${head} Title of ${id}`, `REQ: ${req} · Sprint: 1`, status === null ? '' : `STATUS${status.startsWith('(') ? ' ' : ': '}${status}`];
  if (files !== null) lines.push(`Files: ${files}`);
  lines.push('Done when: it works.');
  return lines.join('\n') + '\n';
}

function fixture(cards) {
  const dir = mkdtempSync(join(tmpdir(), 'cards-graph-'));
  for (const [id, text] of Object.entries(cards)) writeFileSync(join(dir, `${id}.md`), text);
  writeFileSync(join(dir, 'README.md'), '| not a card |\n');
  return dir;
}

test('parseCard reads the header, every after form, the Files list and both STATUS forms', () => {
  const c = parseCard(
    '# T-0098 [P] [SETUP] Autopilot v2: three lanes\n' +
      'REQ: — (enabling; owner decision; after T-0091..T-0093, T-0078 and T-0079) · Sprint: 17\n' +
      'STATUS (2026-11-18, ADR-018 option 2): BLOCKED on D2\n' +
      'Files: tools/a.mjs, `packages/x/**`, apps/api/src/routes.ts (shared), db/migrations/ledger/0001_x.sql (new), src/*.ts (tabs)\n',
  );
  assert.equal(c.id, 'T-0098');
  assert.equal(c.parallel, true);
  assert.equal(c.module, 'SETUP');
  assert.equal(c.title, 'Autopilot v2: three lanes');
  assert.deepEqual(c.after, ['T-0078', 'T-0079', 'T-0091', 'T-0092', 'T-0093']);
  assert.deepEqual(c.files, ['tools/a.mjs', 'packages/x/**', 'apps/api/src/routes.ts', 'db/migrations/ledger/0001_x.sql', 'src/*.ts']);
  assert.match(c.status, /^BLOCKED on D2/);

  const plain = parseCard('# T-0002 [DB] Plain\nREQ: REQ-1 after T-0001 · Sprint: 1\nSTATUS: DONE 2026-11-22\nFiles: x.ts\n');
  assert.equal(plain.parallel, false);
  assert.equal(plain.module, 'DB');
  assert.deepEqual(plain.after, ['T-0001']);
  assert.match(plain.status, /^DONE/);

  const none = parseCard('# T-0003 [DB] No files\nREQ: — · Sprint: 1\n');
  assert.equal(none.files, null);
  assert.equal(none.status, '');
  assert.deepEqual(none.after, []);
});

test('loadCards reads only T-NNNN.md files', () => {
  const dir = fixture({ 'T-0001': card('T-0001'), 'T-0002': card('T-0002') });
  try {
    assert.deepEqual(loadCards(dir).map((c) => c.id), ['T-0001', 'T-0002']);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('doneFromLog accepts a trailing [T-NNNN] with an optional (#N), and nothing looser', () => {
  const done = doneFromLog(
    [
      'feat(a): one [T-0001] (#12)',
      'feat(b): two [T-0002]',
      'docs: slice [T-0091..T-0098] (#496)',
      'feat(c): mentions [T-0003] in the middle (and more)',
      'feat(d): three [T-0004] extra',
    ].join('\n'),
  );
  assert.deepEqual([...done].sort(), ['T-0001', 'T-0002']);
});

test('ready: done by log or STATUS, held statuses, unmet after, and in-flight are excluded', () => {
  const dir = fixture({
    'T-0001': card('T-0001'),
    'T-0002': card('T-0002', { req: 'REQ-1 after T-0001' }),
    'T-0003': card('T-0003', { status: 'DONE 2026-11-22' }),
    'T-0004': card('T-0004', { status: 'RETIRED 2026-12-02 by ADR-019' }),
    'T-0005': card('T-0005', { status: 'DECIDED 2026-11-23' }),
    'T-0006': card('T-0006', { status: 'SCOPING CARD, NOT BUILD-READY' }),
    'T-0007': card('T-0007', { status: '(2026-11-18, ADR-018 option 2): BLOCKED on D2' }),
    'T-0008': card('T-0008', { status: 'needs the OWNER DECISIONS below' }),
    'T-0009': card('T-0009', { status: 'RETIRE UNLESS fund holding is re-opened' }),
    'T-0010': card('T-0010', { status: 'open; needs-human' }),
    'T-0011': card('T-0011', { req: '— (after T-0003, T-0004)' }),
    'T-0012': card('T-0012', { req: '— (after T-0001)' }),
    'T-0013': card('T-0013'),
  });
  try {
    const cards = loadCards(dir);
    const first = analyse(cards, { log: '' });
    assert.deepEqual(first.ready.map((c) => c.id), ['T-0001', 'T-0011', 'T-0013']);
    const reasons = Object.fromEntries(first.blocked.map((b) => [b.id, b.reason]));
    assert.match(reasons['T-0002'], /after T-0001/);
    assert.match(reasons['T-0006'], /SCOPING/);
    assert.match(reasons['T-0007'], /BLOCKED/);
    assert.match(reasons['T-0008'], /OWNER DECISION/);
    assert.match(reasons['T-0009'], /RETIRE UNLESS/);
    assert.match(reasons['T-0010'], /needs-human/);
    assert.equal(reasons['T-0003'], undefined, 'a done card is not blocked');

    const merged = analyse(cards, { log: 'feat(x): y [T-0001] (#5)\n' });
    assert.deepEqual(merged.ready.map((c) => c.id), ['T-0002', 'T-0011', 'T-0012', 'T-0013']);

    const flying = analyse(cards, { log: '', inFlight: ['T-0013'] });
    assert.deepEqual(flying.ready.map((c) => c.id), ['T-0001', 'T-0011']);
    assert.match(flying.blocked.find((b) => b.id === 'T-0013').reason, /in flight/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('filesOverlap: equal paths, globs against paths and globs, directories', () => {
  assert.equal(filesOverlap('a/b.ts', 'a/b.ts'), true);
  assert.equal(filesOverlap('a/b.ts', 'a/c.ts'), false);
  assert.equal(filesOverlap('packages/x/**', 'packages/x/src/a.ts'), true);
  assert.equal(filesOverlap('packages/x/**', 'packages/y/src/a.ts'), false);
  assert.equal(filesOverlap('packages/x/**', 'packages/x/src/**'), true);
  assert.equal(filesOverlap('packages/x/src/*.ts', 'packages/y/src/*.ts'), false);
  assert.equal(filesOverlap('packages/x/', 'packages/x/a.ts'), true);
  assert.equal(filesOverlap('packages/xy/a.ts', 'packages/x/**'), false);
});

test('lanes: greedy in id order, at most max, no shared file, glob or shared plumbing', () => {
  const dir = fixture({
    'T-0001': card('T-0001', { files: 'packages/x/**, specs/tasks/T-0001.md, specs/tasks/README.md' }),
    'T-0002': card('T-0002', { files: 'packages/x/src/a.ts' }),
    'T-0003': card('T-0003', { files: 'db/migrations/ledger/0001_a.sql, specs/tasks/README.md' }),
    'T-0004': card('T-0004', { files: 'db/migrations/ops/0002_b.sql' }),
    'T-0005': card('T-0005', { files: 'apps/web/a.ts, docs/ops/autopilot-log.md' }),
    'T-0006': card('T-0006', { files: 'apps/mobile/a.ts, docs/ops/autopilot-log.md' }),
    'T-0007': card('T-0007', { files: 'apps/admin/a.ts' }),
    'T-0008': card('T-0008', { files: 'apps/other/a.ts' }),
    'T-0009': card('T-0009', { files: null }),
  });
  try {
    const cards = loadCards(dir);
    const r = analyse(cards, { log: '', max: 3 });
    assert.equal(r.ready.length, 9, 'a card without Files is ready, only never laned');
    // T-0001 (x), T-0002 clashes with T-0001, T-0003 (migration), T-0004 clashes with T-0003, T-0005 (log).
    assert.deepEqual(r.lanes.map((c) => c.id), ['T-0001', 'T-0003', 'T-0005']);
    assert.deepEqual(analyse(cards, { log: '', max: 2 }).lanes.map((c) => c.id), ['T-0001', 'T-0003']);
    assert.deepEqual(analyse(cards, { log: '', max: 5 }).lanes.map((c) => c.id), ['T-0001', 'T-0003', 'T-0005', 'T-0007', 'T-0008']);
    assert.ok(!analyse(cards, { log: '', max: 9 }).lanes.some((c) => c.id === 'T-0009'));
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('shared plumbing: the same routes.ts, openapi.yaml, app.ts, client.ts conflict', () => {
  for (const f of ['contracts/openapi.yaml', 'apps/api/src/routes.ts', 'apps/api/src/app.ts', 'packages/sdk/src/client.ts']) {
    const dir = fixture({ 'T-0001': card('T-0001', { files: `a/one.ts, ${f}` }), 'T-0002': card('T-0002', { files: `b/two.ts, ${f}` }), 'T-0003': card('T-0003', { files: 'c/three.ts' }) });
    try {
      assert.deepEqual(analyse(loadCards(dir), { log: '' }).lanes.map((c) => c.id), ['T-0001', 'T-0003'], f);
    } finally {
      rmSync(dir, { recursive: true });
    }
  }
});

test('a dependency cycle is an error naming the cards', () => {
  const dir = fixture({
    'T-0001': card('T-0001', { req: '— (after T-0003)' }),
    'T-0002': card('T-0002', { req: '— (after T-0001)' }),
    'T-0003': card('T-0003', { req: '— (after T-0002)' }),
    'T-0004': card('T-0004'),
  });
  try {
    assert.throws(() => analyse(loadCards(dir), { log: '' }), (e) => /cycle/i.test(e.message) && ['T-0001', 'T-0002', 'T-0003'].every((id) => e.message.includes(id)) && !e.message.includes('T-0004'));
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('the CLI: ready, lanes --json, --git-log file and --in-flight', () => {
  const dir = fixture({
    'T-0001': card('T-0001', { files: 'a.ts' }),
    'T-0002': card('T-0002', { req: '— (after T-0001)', files: 'b.ts' }),
    'T-0003': card('T-0003', { files: 'c.ts' }),
  });
  const log = join(dir, 'log.txt');
  writeFileSync(log, 'feat(a): done [T-0001] (#3)\n');
  try {
    const run = (...args) => spawnSync(process.execPath, [GRAPH, ...args, '--tasks', dir], { encoding: 'utf8' });
    const text = run('ready', '--git-log', log);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /T-0002/);
    assert.match(text.stdout, /T-0003/);
    assert.doesNotMatch(text.stdout, /T-0001 /);

    const json = run('lanes', '--max', '3', '--json', '--git-log', log, '--in-flight', 'T-0003');
    assert.equal(json.status, 0, json.stderr);
    const out = JSON.parse(json.stdout);
    assert.deepEqual(out.ready.map((c) => c.id), ['T-0002']);
    assert.deepEqual(out.lanes.map((c) => c.id), ['T-0002']);
    assert.ok(out.blocked.some((b) => b.id === 'T-0003' && /in flight/.test(b.reason)));

    const bad = spawnSync(process.execPath, [GRAPH, 'nope', '--tasks', dir], { encoding: 'utf8' });
    assert.notEqual(bad.status, 0);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

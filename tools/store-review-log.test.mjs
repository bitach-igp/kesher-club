// Format check for docs/ops/store-review-log.md (T-1269): the rules come first, an example row is
// marked and ignored, and every real row parses; a rejection must name its fix.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const LOG = fileURLToPath(new URL('../docs/ops/store-review-log.md', import.meta.url));
const COLUMNS = ['Date', 'Store', 'Build', 'Outcome', 'Guideline or policy cited', 'What they said', 'Fix', 'Resubmitted', 'Owner'];
const OUTCOMES = ['rejected', 'approved', 'question', 'appeal'];
const FIX = /^(T-\d{4}|notes|none)$/;

const text = readFileSync(LOG, 'utf8');
const lines = text.split('\n');
const cells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
const isExample = (row) => /\(example\)/i.test(row.join(' '));
const tableStarts = lines.map((l, i) => (l.startsWith('|') && cells(l)[0] === 'Date' ? i : -1)).filter((i) => i >= 0);
const tableRows = (start) => {
  const out = [];
  for (let i = start + 2; i < lines.length && lines[i].trim().startsWith('|'); i += 1) out.push(cells(lines[i]));
  return out;
};
// The first table is the example (in the rules); the second is the log itself.
const logStart = tableStarts[1] ?? -1;
const rows = logStart < 0 ? [] : tableRows(logStart).filter((r) => !isExample(r));

test('the log has an example table then the log table, both with the nine columns', () => {
  assert.equal(tableStarts.length, 2, 'expected the example table and the log table');
  for (const s of tableStarts) {
    assert.deepEqual(cells(lines[s]), COLUMNS);
    assert.match(lines[s + 1], /^\|\s*:?-+/, 'separator row missing');
  }
});

test('the rules and a marked example row come before the log table', () => {
  const before = lines.slice(0, logStart).join('\n');
  assert.match(before, /^## Rules/m);
  const example = tableRows(tableStarts[0]);
  assert.ok(example.length >= 1 && example.every(isExample), 'example row must be marked (example)');
});

test('every row parses', () => {
  for (const r of rows) {
    assert.equal(r.length, COLUMNS.length, `row has ${r.length} cells: ${r.join(' | ')}`);
    const [date, store, build, outcome, cited, said, fix, resubmitted, owner] = r;
    assert.match(date, /^\d{4}-\d{2}-\d{2}$/, `bad date ${date}`);
    assert.ok(['apple', 'google'].includes(store), `bad store ${store}`);
    assert.match(build, /^\S+ \(\d+\)$/, `build needs version and build number, like 0.1.0 (3): ${build}`);
    assert.ok(OUTCOMES.includes(outcome), `bad outcome ${outcome}`);
    assert.ok(cited.length > 0 && said.length > 0 && owner.length > 0, 'cited, said and owner are required');
    assert.match(fix, FIX, `bad fix ${fix}`);
    assert.match(resubmitted, /^(\d{4}-\d{2}-\d{2})?$/, `bad resubmitted ${resubmitted}`);
  }
});

test('a rejected row names a fix other than none', () => {
  for (const r of rows.filter((x) => x[3] === 'rejected')) assert.notEqual(r[6], 'none', `rejection without a fix: ${r.join(' | ')}`);
});

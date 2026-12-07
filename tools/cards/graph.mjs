#!/usr/bin/env node
// Card graph: which task cards are ready, and which may run side by side (T-0097).
//
//   node tools/cards/graph.mjs ready [--tasks specs/tasks] [--git-log <file|->] [--in-flight T-0001 T-0002] [--json]
//   node tools/cards/graph.mjs lanes --max 3 [same options]
//
// Pass `git log --format=%s origin/main` as --git-log; without it only a card's own STATUS can mark it done.
// The `[P]` marker is reported but never trusted: lanes are decided by the Files: lists.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ID = /^T-\d{4}$/;
const HELD = [
  ['SCOPING', /SCOPING/],
  ['BLOCKED', /BLOCKED/],
  ['OWNER DECISION', /OWNER DECISION/],
  ['RETIRE UNLESS', /RETIRE UNLESS/],
  ['needs-human', /needs-human/i],
];
const DONE_STATUS = /^(DONE|RETIRED|DECIDED)\b/;
// A card whose work is already on a branch or in a PR: its files are taken, and it is not ready again.
const BUILT_STATUS = /^(built|PR open|PR pending)\b/i;

const SHARED_PREFIXES = ['db/migrations/'];
const SHARED_FILES = ['contracts/openapi.yaml', 'apps/api/src/routes.ts', 'apps/api/src/app.ts', 'packages/sdk/src/client.ts', 'docs/ops/autopilot-log.md'];

function num(id) {
  return Number(id.slice(2));
}
function idOf(n) {
  return `T-${String(n).padStart(4, '0')}`;
}

/** Split on commas that are not inside parentheses. */
function splitTop(text) {
  const parts = [];
  let depth = 0;
  let cur = '';
  for (const ch of text) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  parts.push(cur);
  return parts;
}

function parseAfter(reqLine) {
  const found = new Set();
  const re = /\bafter\s+([^;()·]*)/g;
  let m;
  while ((m = re.exec(reqLine)) !== null) {
    const seg = m[1];
    const tok = /(T-\d{4})(?:\.\.(T-\d{4}))?/g;
    let t;
    while ((t = tok.exec(seg)) !== null) {
      if (t[2]) {
        for (let n = num(t[1]); n <= num(t[2]); n += 1) found.add(idOf(n));
      } else found.add(t[1]);
    }
  }
  return [...found].sort();
}

export function parseCard(text, warn = () => {}) {
  const lines = text.split(/\r?\n/);
  const head = /^#\s+(?:T-)?(T-\d{4})\s+((?:\[[^\]]*\]\s*)*)(.*)$/.exec(lines[0] ?? '');
  if (!head) throw new Error(`not a card: ${(lines[0] ?? '').slice(0, 60)}`);
  const marks = [...head[2].matchAll(/\[([^\]]*)\]/g)].map((x) => x[1]);
  const reqLine = lines.find((l) => l.startsWith('REQ:')) ?? '';
  const statusLine = lines.find((l) => /^STATUS\b/.test(l));
  const filesLine = lines.find((l) => l.startsWith('Files:'));
  let status = '';
  if (statusLine) status = statusLine.replace(/^STATUS\s*(?:\([^)]*\))?\s*:?\s*/, '').trim();
  let files = null;
  if (filesLine) {
    files = splitTop(filesLine.slice('Files:'.length))
      .map((e) => e.replace(/\([^)]*\)/g, '').replace(/`/g, '').trim().replace(/[.;]$/, ''))
      .filter((e) => e !== '')
      .flatMap((e) => {
        if (!/\s/.test(e)) return [e];
        // Prose in a Files entry: keep the path-like tokens (a "/" or a file extension), warn about the rest.
        const tokens = e.split(/[\s,;:]+/).map((t) => t.replace(/[.;:,]+$/, '')).filter((t) => t !== '' && t.toLowerCase() !== 'and');
        const paths = tokens.filter((t) => t.includes('/') || /\.[A-Za-z0-9]+$/.test(t));
        const rest = tokens.filter((t) => !paths.includes(t));
        warn(`${head[1]}: Files entry "${e.replace(/\s+/g, ' ')}" has whitespace; kept ${paths.length ? paths.join(', ') : 'nothing'}${rest.length ? `, ignored ${rest.join(' ')}` : ''}`);
        return paths;
      });
  }
  return {
    id: head[1],
    title: head[3].trim(),
    parallel: marks.includes('P'),
    module: marks.find((x) => x !== 'P') ?? '',
    after: parseAfter(reqLine),
    files,
    status,
  };
}

export function loadCards(dir, warn = () => {}) {
  return readdirSync(dir)
    .filter((f) => /^T-\d{4}\.md$/.test(f))
    .sort()
    .map((f) => parseCard(readFileSync(join(dir, f), 'utf8'), warn));
}

const TAG_RUN = /((?:\s*\[T-\d{4}\])+)(?:\s*\(#\d+\))?\s*$/;
// A merge that only writes, scopes or slices cards builds nothing: its tags must not mark the cards done.
const SPEC_TYPE = /^spec(?:\([^)]*\))?!?:/i;
const SPEC_DOCS = /^docs\((?:specs?|tasks|cards|plan)\)!?:/i;
const SPEC_DESCRIPTION = /^(?:scope|slice|record the deferred scope)\s/i;

/** The cards named by the run of [T-NNNN] tags that ends a merge subject, or null. A range [T-0091..T-0098] is no tag. */
function trailingTags(subject) {
  const m = TAG_RUN.exec(subject);
  return m ? [...m[1].matchAll(/T-\d{4}/g)].map((x) => x[0]) : null;
}

/** Is this a spec, scoping or slicing subject (so it proves no card was built)? */
function isSpecSubject(subject) {
  if (SPEC_TYPE.test(subject) || SPEC_DOCS.test(subject)) return true;
  const description = /^[A-Za-z]+(?:\([^)]*\))?!?:\s*(.*)$/.exec(subject)?.[1] ?? subject;
  return SPEC_DESCRIPTION.test(description);
}

/** Cards cited by the trailing [T-NNNN] tags of a merge subject (optionally followed by (#N)), minus spec merges. */
export function doneFromLog(log) {
  const done = new Set();
  for (const line of String(log ?? '').split(/\r?\n/)) {
    const ids = trailingTags(line);
    if (ids && !isSpecSubject(line)) for (const id of ids) done.add(id);
  }
  return done;
}

/** How many subjects end in a [T-NNNN] tag run (spec merges included): a measure of how much history the log holds. */
export function taggedSubjects(log) {
  return String(log ?? '').split(/\r?\n/).filter((l) => trailingTags(l) !== null).length;
}

function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        i += 1;
        if (glob[i + 1] === '/') {
          i += 1;
          re += '(?:.*/)?';
        } else re += '.*';
      } else re += '[^/]*';
    } else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

function normal(p) {
  const q = p.replace(/^\.\//, '');
  return q.endsWith('/') ? `${q}**` : q;
}

/** Could some file match both the glob and the path (read as a file or as a directory)? Segment by segment. */
function globVsPath(glob, path) {
  const gs = glob.split('/');
  const ps = path.split('/');
  for (let i = 0; ; i += 1) {
    if (i < gs.length && gs[i] === '**') return true;
    if (i >= gs.length || i >= ps.length) return true; // one side ended on a matching directory
    if (!globToRegExp(gs[i]).test(ps[i])) return false;
  }
}

export function filesOverlap(a, b) {
  const x = normal(a);
  const y = normal(b);
  if (x === y) return true;
  const gx = /[*?]/.test(x);
  const gy = /[*?]/.test(y);
  // A path without a glob may name a directory: `packages/x` covers `packages/x/a.ts`.
  if (!gx && !gy) return y.startsWith(`${x}/`) || x.startsWith(`${y}/`);
  if (gx && !gy) return globVsPath(x, y);
  if (gy && !gx) return globVsPath(y, x);
  // Two globs: overlap unless their literal directory prefixes diverge (conservative).
  const px = x.slice(0, x.search(/[*?]/));
  const py = y.slice(0, y.search(/[*?]/));
  return px.startsWith(py) || py.startsWith(px);
}

function sharedKey(p) {
  const q = normal(p);
  const literal = q.search(/[*?]/) < 0 ? q : q.slice(0, q.search(/[*?]/));
  for (const pre of SHARED_PREFIXES) if (literal.startsWith(pre) || (literal !== '' && pre.startsWith(literal))) return pre;
  return SHARED_FILES.find((f) => f === q || f.startsWith(`${q}/`) || (/[*?]/.test(q) && globVsPath(q, f))) ?? null;
}

function lanePaths(card) {
  const own = `specs/tasks/${card.id}.md`;
  return (card.files ?? []).filter((f) => f !== own && f !== 'specs/tasks/README.md');
}

function conflict(a, b) {
  const pa = lanePaths(a);
  const pb = lanePaths(b);
  const sa = new Set(pa.map(sharedKey).filter(Boolean));
  for (const k of pb.map(sharedKey)) if (k && sa.has(k)) return `shared ${k}`;
  for (const x of pa) for (const y of pb) if (filesOverlap(x, y)) return `${x} overlaps ${y}`;
  return null;
}

/** Strongly connected groups that are a real cycle (two or more cards, or a card after itself). */
function cycles(cards) {
  const byId = new Map(cards.map((c) => [c.id, c]));
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const found = [];
  let counter = 0;
  const visit = (id) => {
    index.set(id, counter);
    low.set(id, counter);
    counter += 1;
    stack.push(id);
    onStack.add(id);
    for (const next of byId.get(id).after) {
      if (!byId.has(next)) continue;
      if (!index.has(next)) {
        visit(next);
        low.set(id, Math.min(low.get(id), low.get(next)));
      } else if (onStack.has(next)) low.set(id, Math.min(low.get(id), index.get(next)));
    }
    if (low.get(id) === index.get(id)) {
      const group = [];
      let top;
      do {
        top = stack.pop();
        onStack.delete(top);
        group.push(top);
      } while (top !== id);
      if (group.length > 1 || byId.get(id).after.includes(id)) found.push(group.sort());
    }
  };
  for (const c of cards) if (!index.has(c.id)) visit(c.id);
  return found;
}

export function analyse(cards, { log = '', inFlight = [], assumeDone = [], max = 3, warn = () => {} } = {}) {
  const known = new Set(cards.map((c) => c.id));
  const merged = doneFromLog(log);
  // Closure starts only from cards that were really built: merged, STATUS DONE, or assumed. A RETIRED or
  // DECIDED card was never built, so its `after` proves nothing about the cards before it.
  const seeds = new Set(cards.filter((c) => merged.has(c.id) || /^DONE\b/.test(c.status)).map((c) => c.id));
  for (const id of assumeDone) {
    if (known.has(id)) seeds.add(id);
    else warn(`--assume-done ${id}: no such card`);
  }
  const explicit = new Set([...seeds, ...cards.filter((c) => DONE_STATUS.test(c.status)).map((c) => c.id)]);

  // A cycle fully inside done cards is history; one that touches an open card is an error.
  for (const group of cycles(cards)) {
    if (group.some((id) => !explicit.has(id))) throw new Error(`dependency cycle: ${group.join(' -> ')} -> ${group[0]}`);
  }

  // Closure: a done card that is `after X` means X was done, whatever its subject said.
  const byId = new Map(cards.map((c) => [c.id, c]));
  const done = new Set(explicit);
  const inferredDone = [];
  const queue = [...seeds];
  while (queue.length > 0) {
    for (const a of byId.get(queue.pop())?.after ?? []) {
      if (known.has(a) && !done.has(a)) {
        done.add(a);
        inferredDone.push(a);
        queue.push(a);
      }
    }
  }
  inferredDone.sort();

  const flying = new Set();
  for (const id of inFlight) {
    if (known.has(id)) flying.add(id);
    else warn(`--in-flight ${id}: no such card`);
  }
  const built = new Set(cards.filter((c) => !done.has(c.id) && BUILT_STATUS.test(c.status)).map((c) => c.id));
  const running = cards.filter((c) => (flying.has(c.id) || built.has(c.id)) && !done.has(c.id));

  const ready = [];
  const blocked = [];
  for (const c of cards) {
    if (done.has(c.id)) continue;
    const held = HELD.find(([, re]) => re.test(c.status));
    const open = c.after.filter((a) => !done.has(a));
    let reason = null;
    if (held) reason = `STATUS says ${held[0]}`;
    else if (flying.has(c.id)) reason = 'in flight';
    else if (built.has(c.id)) reason = 'in flight (STATUS says built or PR open)';
    else if (open.length > 0) reason = `after ${open.map((a) => (known.has(a) ? a : `${a} (no such card)`)).join(', ')} not done`;
    if (reason) blocked.push({ id: c.id, reason });
    else ready.push(c);
  }

  // Running cards hold their files: a new lane may not collide with them.
  const lanes = [];
  for (const c of ready) {
    if (lanes.length >= max) break;
    if (c.files === null || c.files.length === 0) continue;
    if (running.every((r) => conflict(r, c) === null) && lanes.every((l) => conflict(l, c) === null)) lanes.push(c);
  }
  return { ready, lanes, blocked, inferredDone };
}

function brief(c) {
  return { id: c.id, parallel: c.parallel, module: c.module, title: c.title, files: c.files };
}

const USAGE = 'usage: graph.mjs ready|lanes [--tasks dir] [--git-log file|-] [--allow-shallow] [--in-flight T-NNNN...] [--assume-done T-NNNN...] [--max n] [--json]';

function parseArgs(argv) {
  const opts = { command: argv[0], tasks: 'specs/tasks', gitLog: null, allowShallow: false, inFlight: [], assumeDone: [], max: 3, json: false };
  const value = (i, flag) => {
    const v = argv[i + 1];
    if (v === undefined || (v.startsWith('--') && v !== '-')) throw new Error(`${flag} needs a value`);
    return v;
  };
  const ids = (i, flag, into) => {
    let n = 0;
    while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      for (const id of argv[i + 1].split(/[,\s]+/).filter(Boolean)) {
        if (!ID.test(id)) throw new Error(`${flag} wants card ids like T-0001, got ${id}`);
        into.push(id);
      }
      i += 1;
      n += 1;
    }
    if (n === 0) throw new Error(`${flag} needs at least one card id`);
    return i;
  };
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--allow-shallow') opts.allowShallow = true;
    else if (a === '--tasks') opts.tasks = value(i++, a);
    else if (a === '--git-log') opts.gitLog = value(i++, a);
    else if (a === '--max') opts.max = Number(value(i++, a));
    else if (a === '--in-flight') i = ids(i, a, opts.inFlight);
    else if (a === '--assume-done') i = ids(i, a, opts.assumeDone);
    else throw new Error(`unknown argument ${a}\n${USAGE}`);
  }
  if (!['ready', 'lanes'].includes(opts.command)) throw new Error(USAGE);
  if (!Number.isInteger(opts.max) || opts.max < 1) throw new Error('--max must be a positive integer');
  return opts;
}

function git(args) {
  const r = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}

/** The merge subjects to judge "done" by, with loud warnings when they cannot be trusted. */
export function readLog(opts, warn) {
  const shallow = git(['rev-parse', '--is-shallow-repository'])?.trim();
  let log;
  if (opts.gitLog !== null) {
    log = readFileSync(opts.gitLog === '-' ? 0 : opts.gitLog, 'utf8');
  } else if (shallow === undefined) {
    warn('WARNING: no --git-log and not inside a git repository: only STATUS lines mark cards done, so `ready` is inflated. Pass `git log --format=%s origin/main`.');
    return '';
  } else {
    if (shallow === 'true' && !opts.allowShallow) {
      throw new Error('this repository is a shallow clone, so merged cards are hidden and `ready` would be wrong. Run `git fetch --unshallow`, pass --git-log, or pass --allow-shallow.');
    }
    log = git(['log', '--format=%s', git(['rev-parse', '--verify', '-q', 'origin/main']) === null ? 'HEAD' : 'origin/main']) ?? '';
  }
  if (shallow === 'true') warn('WARNING: shallow clone: merged cards are hidden and `ready` is inflated.');
  const tagged = taggedSubjects(log);
  if (tagged < 10) warn(`WARNING: the git log has only ${tagged} subject(s) ending in [T-NNNN]; merged cards are probably missing and \`ready\` is inflated.`);
  return log;
}

export function main(argv, warn = (m) => process.stderr.write(`graph: ${m}\n`)) {
  const opts = parseArgs(argv);
  const log = readLog(opts, warn);
  const cards = loadCards(opts.tasks, warn);
  const result = analyse(cards, { log, inFlight: opts.inFlight, assumeDone: opts.assumeDone, max: opts.max, warn });
  if (opts.json) {
    return JSON.stringify({ ready: result.ready.map(brief), lanes: result.lanes.map(brief), blocked: result.blocked, inferredDone: result.inferredDone }, null, 2);
  }
  const row = (c) => `${c.id}${c.parallel ? ' [P]' : '    '} ${c.module.padEnd(7)} ${c.title}`;
  const out = [`ready (${result.ready.length}):`, ...result.ready.map(row)];
  if (opts.command === 'lanes') out.push('', `lanes (max ${opts.max}):`, ...result.lanes.map(row));
  out.push('', `blocked: ${result.blocked.length}`);
  out.push(`inferred done (${result.inferredDone.length}): ${result.inferredDone.join(' ')}`);
  return out.join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(`${main(process.argv.slice(2))}\n`);
  } catch (e) {
    process.stderr.write(`graph: ${e.message}\n`);
    process.exit(1);
  }
}

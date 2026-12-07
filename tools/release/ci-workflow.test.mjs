// Tests for .github/workflows/ci.yml (T-0091): the `postgres` job applies db/roles.sql and every migration twice on a real
// Postgres 16 service, validates each schema's atlas.sum with the Atlas version the migrate image pins, and no workflow runs a
// container image that is `:latest` or untagged. Run with `node --test tools/release/*.test.mjs` (the root `pnpm test` does).
// The repo has no YAML dependency, so the workflows are read with a small indentation parser for the layout they use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCHEMA_ORDER } from '../../db/migrate.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const workflowsDir = path.join(root, '.github/workflows');
const ciText = fs.readFileSync(path.join(workflowsDir, 'ci.yml'), 'utf8');

const indentOf = (l) => l.length - l.trimStart().length;
const isContent = (l) => l.trim() !== '' && !l.trimStart().startsWith('#');

/** The lines after the line at `start`, while they are blank, comments or indented deeper than `indent`. */
function childLines(lines, start, indent) {
  const out = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (isContent(lines[i]) && indentOf(lines[i]) <= indent) break;
    out.push(lines[i]);
  }
  return out;
}

/** jobs.<id> -> its lines, for a workflow laid out with two-space indentation. */
function jobsOf(text) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l === 'jobs:');
  assert.notEqual(start, -1, 'workflow has no jobs:');
  const jobs = {};
  let current;
  for (const l of childLines(lines, start, 0)) {
    const m = /^ {2}([A-Za-z][A-Za-z0-9_-]*):\s*$/.exec(l);
    if (m) jobs[m[1]] = current = [];
    else if (current) current.push(l);
  }
  return jobs;
}

/** The value of `key:` directly at `indent` within `lines`, inline or as a `|` block. */
function scalar(lines, key, indent) {
  const i = lines.findIndex((l) => new RegExp(`^ {${indent}}${key}:`).test(l));
  if (i === -1) return undefined;
  const rest = lines[i].slice(indent + key.length + 1).trim();
  if (rest === '|' || rest === '>') return childLines(lines, i, indent).map((l) => l.trim()).join('\n');
  return rest.replace(/^["']|["']$/g, '');
}

function section(lines, key, indent) {
  const i = lines.findIndex((l) => l === `${' '.repeat(indent)}${key}:`);
  return i === -1 ? undefined : childLines(lines, i, indent);
}

/** Steps of a job (`steps:` at four spaces, items at six) as { name, run, text, env }. */
function stepsOf(jobLines) {
  const body = section(jobLines, 'steps', 4) ?? [];
  const steps = [];
  for (const l of body) {
    if (/^ {6}- /.test(l)) steps.push([l.replace(/^ {6}- /, '        ')]);
    else if (steps.length > 0) steps.at(-1).push(l);
  }
  return steps.map((s) => ({
    name: scalar(s, 'name', 8) ?? scalar(s, 'uses', 8) ?? scalar(s, 'run', 8) ?? '',
    run: scalar(s, 'run', 8) ?? '',
    text: s.join('\n'),
  }));
}

/** Job-level `env:` as a plain object. */
function envOf(jobLines) {
  const env = {};
  for (const l of section(jobLines, 'env', 4) ?? []) {
    const m = /^ {6}([A-Z0-9_]+):\s*(.*)$/.exec(l);
    if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
  }
  return env;
}

/** A reference carries an explicit tag that is not `latest`, or an `@sha256:` digest. */
function isPinnedImage(ref) {
  if (/@sha256:[0-9a-f]{64}$/.test(ref)) return true;
  if (ref.includes('${{')) return false;
  const last = ref.split('/').at(-1);
  const colon = last.indexOf(':');
  if (colon === -1) return false;
  const tag = last.slice(colon + 1);
  return tag !== '' && tag !== 'latest';
}

const VALUE_FLAGS = new Set(['-v', '--volume', '-e', '--env', '--env-file', '-w', '--workdir', '-u', '--user', '-p', '--publish', '--name', '--network', '--entrypoint', '--platform', '--mount', '-l', '--label', '--add-host', '--cpus', '-m', '--memory', '--pull', '--shm-size']);

/** Splits a shell command line into words, honouring single and double quotes (enough for the workflows' docker lines). */
function words(command) {
  return [...command.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
}

/** The image argument of every `docker run` in a workflow's text (continuation lines joined). */
function dockerRunImages(text) {
  const joined = text.split('\n').filter((l) => !l.trimStart().startsWith('#')).join('\n').replace(/\\\n/g, ' ');
  const images = [];
  for (const line of joined.split('\n')) {
    const at = line.indexOf('docker run ');
    if (at === -1) continue;
    const argv = words(line.slice(at + 'docker run '.length));
    for (let i = 0; i < argv.length; i += 1) {
      const a = argv[i];
      if (a.startsWith('-')) {
        if (!a.includes('=') && VALUE_FLAGS.has(a)) i += 1;
        continue;
      }
      images.push(a);
      break;
    }
  }
  return images;
}

/** Every `container:` image and `services.<name>.image` of every job in a workflow's text. */
function jobImages(text) {
  const images = [];
  for (const [id, jobLines] of Object.entries(jobsOf(text))) {
    const inline = jobLines.find((l) => /^ {4}container:\s*\S/.test(l));
    if (inline) images.push({ where: `${id}.container`, ref: inline.replace(/^ {4}container:\s*/, '').trim() });
    const container = section(jobLines, 'container', 4);
    if (container) images.push({ where: `${id}.container.image`, ref: scalar(container, 'image', 6) ?? '' });
    const services = section(jobLines, 'services', 4) ?? [];
    services.forEach((l, i) => {
      const m = /^ {6}([A-Za-z0-9_-]+):\s*$/.exec(l);
      if (m) images.push({ where: `${id}.services.${m[1]}.image`, ref: scalar(childLines(services, i, 6), 'image', 8) ?? '' });
    });
  }
  return images;
}

const ciJobs = jobsOf(ciText);
const pg = ciJobs['postgres'];
const pgSteps = pg ? stepsOf(pg) : [];
const pgEnv = pg ? envOf(pg) : {};
const atlasPin = /^ARG ATLAS_IMAGE=arigaio\/atlas:(\S+)$/m.exec(fs.readFileSync(path.join(root, 'tools/migrate/Dockerfile'), 'utf8'))?.[1];

test('the image checks refuse :latest and untagged references and accept tags and digests', () => {
  assert.ok(isPinnedImage('postgres:16'));
  assert.ok(isPinnedImage('ghcr.io/zaproxy/zaproxy:2.16.0'));
  assert.ok(isPinnedImage(`semgrep/semgrep@sha256:${'a'.repeat(64)}`));
  assert.ok(isPinnedImage('localhost:5000/team/tool:1.2'));
  for (const bad of ['semgrep/semgrep', 'tufin/oasdiff:latest', 'localhost:5000/team/tool', 'x:', '${{ inputs.image }}']) assert.ok(!isPinnedImage(bad), bad);
  assert.deepEqual(dockerRunImages('run: |\n  docker run --rm -v "/a b:/c:ro" \\\n    -e X=1 --add-host=h:g tufin/oasdiff:latest breaking a b\n  # docker run commented:latest\n'), ['tufin/oasdiff:latest']);
  const sample = 'jobs:\n  a:\n    container:\n      image: semgrep/semgrep\n  b:\n    container: node:22\n  c:\n    services:\n      db:\n        image: postgres\n        ports:\n          - 5432:5432\n';
  assert.deepEqual(jobImages(sample).map((x) => `${x.where}=${x.ref}`), ['a.container.image=semgrep/semgrep', 'b.container=node:22', 'c.services.db.image=postgres']);
});

test('no workflow runs a container image that is :latest or untagged', () => {
  const files = fs.readdirSync(workflowsDir).filter((f) => /\.ya?ml$/.test(f));
  assert.ok(files.includes('ci.yml'));
  const seen = [];
  for (const f of files) {
    const text = fs.readFileSync(path.join(workflowsDir, f), 'utf8');
    for (const { where, ref } of jobImages(text)) seen.push({ where: `${f} ${where}`, ref });
    for (const ref of dockerRunImages(text)) seen.push({ where: `${f} docker run`, ref });
  }
  assert.ok(seen.some((s) => s.where.includes('semgrep')), 'the semgrep container is checked');
  assert.ok(seen.some((s) => s.ref.startsWith('tufin/oasdiff')), 'the oasdiff docker run is checked');
  for (const s of seen) assert.ok(isPinnedImage(s.ref), `${s.where}: ${s.ref} must carry a version tag or an @sha256: digest`);
});

test('no workflow installs Atlas through the atlasgo.sh script', () => {
  for (const f of fs.readdirSync(workflowsDir)) assert.doesNotMatch(fs.readFileSync(path.join(workflowsDir, f), 'utf8'), /atlasgo\.sh/, f);
});

test('ci.yml has a postgres job with a Postgres 16 service and a health check', () => {
  assert.ok(pg, 'ci.yml has a job `postgres`');
  const services = section(pg, 'services', 4);
  assert.ok(services, 'postgres job has services:');
  const i = services.findIndex((l) => /^ {6}postgres:\s*$/.test(l));
  assert.notEqual(i, -1, 'services.postgres');
  const svc = childLines(services, i, 6);
  const image = scalar(svc, 'image', 8);
  assert.match(image, /^postgres:16(\.\d+)?(-[a-z0-9.]+)?(@sha256:[0-9a-f]{64})?$|^postgres@sha256:[0-9a-f]{64}$/, 'a major-pinned postgres:16 tag or a digest');
  const options = svc.join('\n');
  assert.match(options, /--health-cmd[ =]"?pg_isready/, 'a pg_isready health check');
  assert.match(options, /POSTGRES_PASSWORD:\s*\S+/, 'a throwaway literal password');
  assert.doesNotMatch(options, /secrets\./, 'no secret: the password is a throwaway literal');
});

test('the job applies db/roles.sql with ON_ERROR_STOP, then migrates twice and requires nothing pending the second time', () => {
  const roles = pgSteps.findIndex((s) => /\bpsql\b/.test(s.run) && s.run.includes('db/roles.sql'));
  assert.notEqual(roles, -1, 'a step runs psql -f db/roles.sql');
  assert.match(pgSteps[roles].run, /-v ON_ERROR_STOP=1/);
  const migrates = pgSteps.map((s, i) => ({ s, i })).filter(({ s }) => /node db\/migrate\.mjs --url /.test(s.run));
  assert.equal(migrates.length, 2, 'node db/migrate.mjs --url runs in exactly two steps');
  assert.ok(migrates[0].i > roles, 'roles come before the first apply');
  const second = migrates[1].s.run;
  assert.match(second, /No migration files to execute/, 'the second run is checked for "nothing pending"');
  assert.match(second, /Migrating to version/, 'and fails on any migration it applied');
  assert.match(second, /\$SCHEMAS|\$\{SCHEMAS\}/, 'one "nothing pending" line per schema');
});

test('the job validates every schema directory in SCHEMA_ORDER with atlas migrate validate', () => {
  assert.deepEqual((pgEnv.SCHEMAS ?? '').split(/\s+/).filter(Boolean), SCHEMA_ORDER, 'job env SCHEMAS lists SCHEMA_ORDER');
  const validate = pgSteps.find((s) => /atlas migrate validate/.test(s.run));
  assert.ok(validate, 'a step runs atlas migrate validate');
  assert.match(validate.run, /for \w+ in \$SCHEMAS/);
  assert.match(validate.run, /--dir "?file:\/\/db\/migrations\/\$\{?\w+\}?"?/);
});

test('Atlas is the Dockerfile version, downloaded from the release site and checked against a SHA-256', () => {
  assert.ok(atlasPin, 'tools/migrate/Dockerfile pins ARG ATLAS_IMAGE=arigaio/atlas:<version>');
  const install = pgSteps.find((s) => /install atlas/i.test(s.name));
  assert.ok(install, 'an "Install Atlas" step');
  assert.match(install.text, new RegExp(`ATLAS_VERSION:\\s*v${atlasPin.replace(/\./g, '\\.')}\\s*$`, 'm'), 'same version as the migrate image');
  assert.match(install.text, /ATLAS_SHA256:\s*[0-9a-f]{64}\s*$/m, 'the expected digest is pinned in the workflow');
  assert.match(install.run, /https:\/\/release\.ariga\.io\/atlas\b/);
  assert.match(install.run, /\.sha256/, 'the published checksum is fetched');
  assert.match(install.run, /sha256sum -c/);
  assert.doesNotMatch(install.run, /latest|curl[^\n]*\|\s*(ba)?sh/);
  const installAt = pgSteps.indexOf(install);
  assert.ok(pgSteps.findIndex((s) => /node db\/migrate\.mjs/.test(s.run)) > installAt, 'installed before the first apply');
});

test('the job leaves TEST_PG_URL exported for the integration suite (T-0092)', () => {
  assert.match(pgEnv.TEST_PG_URL ?? '', /^postgres:\/\/postgres:[^@]+@(localhost|127\.0\.0\.1):5432\/\w+\?sslmode=disable$/);
  assert.ok(pgSteps.some((s) => /--url "\$TEST_PG_URL"/.test(s.run)), 'the applies use it');
});

/** Job-level `permissions:` as a plain object (block form only). */
function permissionsOf(jobLines) {
  const perms = section(jobLines, 'permissions', 4);
  if (!perms) return undefined;
  const out = {};
  for (const l of perms) {
    const m = /^ {6}([a-z-]+):\s*([a-z]+)\s*$/.exec(l);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

test('every ci.yml job declares contents: read and nothing more, so none inherits the workflow-level security-events: write', () => {
  assert.ok(pg, 'ci.yml has a job `postgres`');
  assert.deepEqual(permissionsOf(pg), { contents: 'read' }, 'the postgres job');
  for (const [id, jobLines] of Object.entries(ciJobs)) assert.deepEqual(permissionsOf(jobLines), { contents: 'read' }, `ci.yml job ${id}`);
});

// T-0092: the real-Postgres suites run in the `postgres` job, and a run that executed nothing (or skipped everything) fails it.
const stepNamed = (re) => pgSteps.find((s) => re.test(s.name));

test('the postgres job sets throwaway passwords on the service roles and exports one login URL per role', () => {
  const step = stepNamed(/service roles/i);
  assert.ok(step, 'a "Service roles" step');
  assert.match(step.run, /psql "\$TEST_PG_URL" -v ON_ERROR_STOP=1/);
  for (const role of ['club_app', 'club_jit', 'club_readonly']) assert.match(step.run, new RegExp(`alter role ${role} password '[\\w-]+'`), role);
  assert.match(step.run, /grant connect on database club to club_app, club_jit, club_readonly/, 'roles.sql leaves CONNECT to the deployer');
  assert.doesNotMatch(step.text, /secrets\./, 'a CI-only literal, never a secret');
  const urls = { club_app: pgEnv.TEST_PG_URL_APP, club_jit: pgEnv.TEST_PG_URL_JIT, club_readonly: pgEnv.TEST_PG_URL_READONLY };
  for (const [role, url] of Object.entries(urls)) assert.match(url ?? '', new RegExp(`^postgres://${role}:[\\w-]+@(localhost|127\\.0\\.0\\.1):5432/club\\?sslmode=disable$`), `${role} URL`);
  assert.equal(pgEnv.TEST_PG_JIT_URL, pgEnv.TEST_PG_URL_JIT, 'jit.pg.test.ts reads TEST_PG_JIT_URL');
  const password = (u) => /:\/\/[^:]+:([^@]+)@/.exec(u)[1];
  for (const u of Object.values(urls)) assert.match(step.run, new RegExp(`password '${password(u)}'`), 'the URL password is the one the step sets');
});

test('after the second migrate the job installs, runs `pnpm db:it` with DB_IT_REQUIRED, then the *.pg.test.ts suites with TEST_PG_URL set', () => {
  const second = pgSteps.map((s, i) => ({ s, i })).filter(({ s }) => /node db\/migrate\.mjs --url /.test(s.run))[1].i;
  const roles = pgSteps.indexOf(stepNamed(/service roles/i));
  const install = pgSteps.findIndex((s, i) => i > second && /^pnpm install --frozen-lockfile$/.test(s.run.trim()));
  const dbIt = pgSteps.findIndex((s) => /\bpnpm db:it\b/.test(s.run));
  const vitest = pgSteps.findIndex((s) => /vitest run \.pg\.test\.ts/.test(s.run));
  assert.ok(roles > second && install > roles, 'roles, then install, after the second apply');
  assert.ok(dbIt > install && vitest > dbIt, 'install, db:it, then vitest');
  assert.match(pgSteps[dbIt].text, /DB_IT_REQUIRED:\s*'?1'?/, 'a missing TEST_PG_URL fails db/it instead of skipping it');
  assert.match(pgSteps[dbIt].run, /set -o pipefail/);
  assert.match(pgSteps[dbIt].run, /\| tee db-it\.log/);
  assert.match(pgSteps[vitest].run, /--reporter=json/);
  assert.match(pgSteps[vitest].run, /pnpm --filter @zuz\/api exec vitest run/);
  assert.equal(pgSteps[vitest].text.includes('TEST_PG_URL:'), false, 'TEST_PG_URL comes from the job env, not a per-step copy');
  assert.match(pgEnv.TEST_PG_URL, /^postgres:\/\//);
  assert.ok(pgSteps.some((s) => /^pnpm\/action-setup@v4$/.test(s.name)), 'pnpm is set up before the install');
});

/** Runs a step's script in `dir` the way GitHub runs `bash -e`, with the given environment; returns { status, out }. */
function runStep(step, dir, env = {}) {
  const r = spawnSync('bash', ['-e', '-c', step.run], { cwd: dir, env: { ...process.env, ...env }, encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

test('the db/it guard fails on a log with no passing test, a skip, a failure or fewer than three real-Postgres suites', () => {
  const guard = stepNamed(/db\/it ran and skipped nothing/);
  assert.ok(guard, 'a guard step after the db/it run');
  const suites = ['grants', 'constraints', 'races'].map((n) => `# Subtest: ${n} (real Postgres)`).join('\n');
  const log = (summary, extra = suites) => `${extra}\n1..3\n# tests 36\n# suites 4\n# pass ${summary.pass}\n# fail ${summary.fail ?? 0}\n# cancelled 0\n# skipped ${summary.skipped ?? 0}\n# todo 0\n`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-guard-'));
  try {
    const verdict = (text) => { fs.writeFileSync(path.join(dir, 'db-it.log'), text); return runStep(guard, dir).status; };
    assert.equal(verdict(log({ pass: 36 })), 0, 'a full run passes');
    assert.notEqual(verdict(log({ pass: 0 })), 0, 'zero passing tests');
    assert.notEqual(verdict(log({ pass: 30, skipped: 6 })), 0, 'skipped tests');
    assert.notEqual(verdict(log({ pass: 30, fail: 1 })), 0, 'a failure');
    assert.notEqual(verdict(log({ pass: 3 }, '# Subtest: only the parser tests')), 0, 'the real-Postgres suites did not run');
    assert.notEqual(verdict(''), 0, 'an empty log');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the *.pg.test.ts guard fails when vitest ran nothing, skipped a suite, or missed a file', () => {
  const guard = stepNamed(/\*\.pg\.test\.ts suites ran and none was skipped/);
  assert.ok(guard, 'a guard step after the vitest run');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-guard-'));
  try {
    fs.mkdirSync(path.join(dir, 'apps/api/src/a'), { recursive: true });
    for (const f of ['a/one.pg.test.ts', 'two.pg.test.ts', 'pg.test.ts']) fs.writeFileSync(path.join(dir, 'apps/api/src', f), '');
    const report = (over = {}, files = ['/x/one.pg.test.ts', '/x/two.pg.test.ts']) => ({ numTotalTests: 6, numPassedTests: 6, numPendingTests: 0, numTodoTests: 0, numFailedTests: 0, testResults: files.map((name) => ({ name })), ...over });
    const verdict = (r) => { fs.writeFileSync(path.join(dir, 'vitest-pg.json'), JSON.stringify(r)); return runStep(guard, dir, { GITHUB_WORKSPACE: dir }).status; };
    assert.equal(verdict(report()), 0, 'every *.pg.test.ts ran and passed (src/pg.test.ts is not one of them)');
    assert.notEqual(verdict(report({ numTotalTests: 0, numPassedTests: 0 }, [])), 0, 'no test ran');
    assert.notEqual(verdict(report({ numPassedTests: 4, numPendingTests: 2 })), 0, 'a suite was skipped');
    assert.notEqual(verdict(report({ numPassedTests: 5, numFailedTests: 1 })), 0, 'a failure');
    assert.notEqual(verdict(report({}, ['/x/one.pg.test.ts'])), 0, 'a file did not run');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// T-0093 (reverses T-0029): CI runs on pull requests, the merge queue, pushes to main and by hand, and builds every service image
// that release.yml builds on each pull request and merge-group run, without a registry login or an OIDC token.

/** Top-level `on:` as { event -> its lines }. */
function triggersOf(text) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l === 'on:');
  assert.notEqual(start, -1, 'workflow has an on: block');
  const out = {};
  let current;
  for (const l of childLines(lines, start, 0)) {
    const m = /^ {2}([a-z_]+):\s*(.*)$/.exec(l);
    if (m) out[m[1]] = current = m[2].trim() === '' ? [] : [`    ${m[2].trim()}`];
    else if (current && isContent(l)) current.push(l);
  }
  return out;
}

/** The `- { app: x, file: y }` rows of a job's `strategy.matrix.include`, sorted by app. */
function matrixOf(jobLines) {
  const rows = [];
  for (const l of jobLines) {
    const m = /^ {10}- \{ app: ([a-z0-9-]+), file: (\S+) \}\s*$/.exec(l);
    if (m) rows.push({ app: m[1], file: m[2] });
  }
  return rows.sort((a, b) => a.app.localeCompare(b.app));
}

/** Top-level `concurrency:` as { group, cancel }. */
function concurrencyOf(text) {
  const lines = text.split('\n');
  const i = lines.findIndex((l) => l === 'concurrency:');
  assert.notEqual(i, -1, 'workflow has a top-level concurrency:');
  const body = childLines(lines, i, 0);
  return { group: scalar(body, 'group', 2) ?? '', cancel: scalar(body, 'cancel-in-progress', 2) ?? '' };
}

const releaseText = fs.readFileSync(path.join(workflowsDir, 'release.yml'), 'utf8');
const images = ciJobs['images'];
const imageSteps = images ? stepsOf(images) : [];

test('ci.yml runs on pull_request, merge_group, pushes to main only, and workflow_dispatch; never pull_request_target', () => {
  const on = triggersOf(ciText);
  assert.deepEqual(Object.keys(on).sort(), ['merge_group', 'pull_request', 'push', 'workflow_dispatch']);
  const push = on.push.join('\n');
  assert.match(push, /^ {4}branches:\s*\[\s*main\s*\]\s*$/m, 'push is limited to branches: [main]');
  assert.doesNotMatch(push, /tags:|paths/, 'no tag or path filter on push');
  assert.doesNotMatch(ciText, /pull_request_target/);
});

test('each push to main gets its own concurrency group; only pull requests cancel in progress', () => {
  const { group, cancel } = concurrencyOf(ciText);
  assert.match(group, /github\.ref/, 'grouped by ref');
  assert.match(group, /github\.event_name == 'push' && github\.sha/, 'a push adds its commit, so no merge to main is left without a result');
  assert.equal(cancel, "${{ github.event_name == 'pull_request' }}", 'cancel-in-progress is true only for pull_request');
});

test('ci.yml has an images job building exactly the Dockerfiles release.yml builds', () => {
  assert.ok(images, 'ci.yml has a job `images`');
  const release = jobsOf(releaseText)['image'];
  assert.ok(release, 'release.yml has a job `image`');
  const want = matrixOf(release);
  assert.deepEqual(want.map((r) => r.app), ['admin', 'api', 'console', 'migrate', 'worker'], 'release builds the five service images');
  assert.deepEqual(matrixOf(images), want, 'same apps and Dockerfiles as release.yml');
  for (const { file } of want) assert.ok(fs.existsSync(path.join(root, file)), `${file} exists`);
  assert.match(images.join('\n'), /^ {6}fail-fast: false$/m, 'one broken image does not hide the others');
});

test('the images job builds with Buildx and the GitHub Actions cache, pushes nothing and logs in nowhere', () => {
  const text = images.join('\n');
  assert.ok(imageSteps.some((s) => /^docker\/setup-buildx-action@v\d+$/.test(s.name)), 'Buildx is set up');
  const build = imageSteps.filter((s) => /^\s*uses: docker\/build-push-action@v\d+\s*$/m.test(s.text));
  assert.equal(build.length, 1, 'one docker/build-push-action step');
  const b = build[0].text;
  assert.match(b, /^ {10}push: false\s*$/m, 'push: false');
  assert.match(b, /^ {10}file: \$\{\{ matrix\.file \}\}\s*$/m);
  assert.match(b, /^ {10}context: \.\s*$/m, 'the repository root is the context, as in release.yml');
  assert.match(b, /type=gha,scope=ci-\$\{\{ matrix\.app \}\}/, 'a cache scope of its own per app');
  assert.match(b, /cache-to: type=gha,scope=ci-\$\{\{ matrix\.app \}\}/);
  assert.doesNotMatch(text, /login|configure-aws-credentials|secrets\.|id-token|registry/i, 'no registry login, credentials or token');
  assert.doesNotMatch(ciText, /id-token/, 'no job or workflow asks for an OIDC token');
});

test('the images job runs on pull_request and merge_group only (release builds main, T-0095)', () => {
  const cond = images.find((l) => /^ {4}if:/.test(l))?.replace(/^ {4}if:\s*/, '').trim();
  assert.equal(cond, "github.event_name == 'pull_request' || github.event_name == 'merge_group'");
});

test('the oasdiff step resolves its base on merge_group from merge_group.base_sha, and on pull_request from the base branch', () => {
  const steps = stepsOf(ciJobs['openapi']);
  const step = steps.find((s) => /oasdiff/.test(s.run));
  assert.ok(step, 'an oasdiff step');
  const cond = step.text.split('\n').find((l) => /^ {8}if:/.test(l)) ?? '';
  assert.match(cond, /github\.event_name == 'pull_request'/);
  assert.match(cond, /github\.event_name == 'merge_group'/);
  assert.match(step.text, /github\.event\.merge_group\.base_sha/);
  assert.match(step.text, /github\.base_ref/);
  assert.doesNotMatch(step.run, /\$\{\{/, 'event values reach the script through env, not interpolated into it');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-oasdiff-'));
  try {
    const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    fs.mkdirSync(path.join(dir, 'contracts'));
    fs.writeFileSync(path.join(dir, 'contracts/openapi.yaml'), 'base\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD').stdout.trim();
    git('update-ref', 'refs/remotes/origin/main', base);
    fs.writeFileSync(path.join(dir, 'contracts/openapi.yaml'), 'head\n');
    git('commit', '-qam', 'head');
    const resolve = step.run.split('\n').filter((l) => !/docker run|^\s*-v |tufin\/oasdiff/.test(l)).join('\n').replace(/\\$/gm, '');
    for (const env of [{ EVENT: 'merge_group', BASE_SHA: base, BASE_REF: '' }, { EVENT: 'pull_request', BASE_SHA: '', BASE_REF: 'main' }]) {
      fs.rmSync('/tmp/base-openapi.yaml', { force: true });
      const r = runStep({ run: resolve }, dir, env);
      assert.equal(r.status, 0, `${env.EVENT}: ${r.out}`);
      assert.equal(fs.readFileSync('/tmp/base-openapi.yaml', 'utf8'), 'base\n', `${env.EVENT} resolves the base contract`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Tests for .github/workflows/ci.yml (T-0091): the `postgres` job applies db/roles.sql and every migration twice on a real
// Postgres 16 service, validates each schema's atlas.sum with the Atlas version the migrate image pins, and no workflow runs a
// container image that is `:latest` or untagged. Run with `node --test tools/release/*.test.mjs` (the root `pnpm test` does).
// The repo has no YAML dependency, so the workflows are read with a small indentation parser for the layout they use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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

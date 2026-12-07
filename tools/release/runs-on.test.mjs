// T-1203: every job of every workflow picks its runner from the repository variable CI_RUNS_ON, falling back to ubuntu-latest when
// the variable is unset, so the owner moves CI to the self-hosted runner (tools/runner/setup.sh) by setting one variable and back by
// deleting it. Three ci.yml jobs publish a fixed host port or write a fixed host path, so on the self-hosted machine they go to the
// one instance labelled `zuz-serial` (one job at a time). The jobs listed in EXCEPTIONS stay on GitHub-hosted runners for the reason
// beside each; docs/setup/self-hosted-runner.md repeats them. Run by the root `pnpm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const workflowsDir = path.join(root, '.github/workflows');

const VARIABLE_FORM = `\${{ fromJSON(vars.CI_RUNS_ON || '"ubuntu-latest"') }}`;
const SERIAL_FORM = `\${{ vars.CI_RUNS_ON && fromJSON('["self-hosted","linux","x64","zuz-serial"]') || 'ubuntu-latest' }}`;

/** ci.yml jobs that must not run twice at once on one machine. */
const SERIAL = {
  'ci.yml:postgres': 'its Postgres service publishes host port 5432, and it installs atlas into /usr/local/bin',
  'ci.yml:openapi': 'oasdiff reads the base contract from the fixed host path /tmp/base-openapi.yaml',
  'ci.yml:tfsec': 'it installs tfsec into /usr/local/bin',
};

/** Jobs that stay on GitHub-hosted runners: a fresh VM per run, never shared with pull-request code. */
const EXCEPTIONS = {
  'deploy.yml:verify': 'first job of the prod deploy chain: its result gates the job that assumes the prod CI role',
  'deploy.yml:deploy': 'assumes the prod CI role (OIDC subject environment:prod) behind the prod environment approval',
  'deploy-web.yml:deploy': 'assumes the prod CI role (environment:prod) and publishes the prod web site',
  'release.yml:resolve': 'decides which commit becomes a release image; a tampered host could hand the build a commit not on main',
  'release.yml:image': 'builds and pushes the images prod runs; a shared Docker daemon and layer cache could poison them',
  'release.yml:summary': 'part of the release chain; kept with it so release.yml is one trust domain',
  'mobile-build.yml:build': 'reads the mobile-prod environment EXPO_TOKEN and submits store builds',
};

const indentOf = (l) => l.length - l.trimStart().length;
const isContent = (l) => l.trim() !== '' && !l.trimStart().startsWith('#');

/** jobs.<id> -> the job's own runs-on values (four-space indentation), for the two-space layout every workflow uses. */
function runsOnByJob(text) {
  const lines = text.split('\n');
  const start = lines.indexOf('jobs:');
  assert.notEqual(start, -1, 'workflow has no jobs:');
  const jobs = {};
  let current;
  for (const l of lines.slice(start + 1)) {
    if (isContent(l) && indentOf(l) === 0) break;
    const job = /^ {2}([A-Za-z][\w-]*):\s*$/.exec(l);
    if (job) {
      current = jobs[job[1]] = [];
      continue;
    }
    const runsOn = /^ {4}runs-on:\s*(.*?)\s*$/.exec(l);
    if (runsOn && current) current.push(runsOn[1]);
  }
  return jobs;
}

const workflows = fs.readdirSync(workflowsDir).filter((f) => /\.ya?ml$/.test(f)).sort();
const all = workflows.flatMap((f) =>
  Object.entries(runsOnByJob(fs.readFileSync(path.join(workflowsDir, f), 'utf8'))).map(([job, values]) => ({ key: `${f}:${job}`, values })),
);

test('the workflows were read and every job has exactly one runs-on', () => {
  assert.ok(workflows.includes('ci.yml'));
  assert.ok(all.length >= 20, `found only ${all.length} jobs`);
  for (const { key, values } of all) assert.equal(values.length, 1, `${key} has ${values.length} runs-on lines`);
});

test('every job takes its runner from CI_RUNS_ON, or is a documented exception', () => {
  for (const { key, values } of all) {
    const [value] = values;
    if (key in EXCEPTIONS) assert.equal(value, 'ubuntu-latest', `${key} is an exception (${EXCEPTIONS[key]}) and stays on ubuntu-latest`);
    else if (key in SERIAL) assert.equal(value, SERIAL_FORM, `${key} must use the zuz-serial form (${SERIAL[key]})`);
    else assert.equal(value, VARIABLE_FORM, `${key} must use runs-on: ${VARIABLE_FORM}`);
  }
});

test('the exception and serial lists name only jobs that exist', () => {
  const keys = new Set(all.map((j) => j.key));
  for (const key of [...Object.keys(EXCEPTIONS), ...Object.keys(SERIAL)]) assert.ok(keys.has(key), `${key} is listed but is not a job`);
});

test('the fallback is ubuntu-latest and the self-hosted labels match the bootstrap script', () => {
  assert.match(VARIABLE_FORM, /'"ubuntu-latest"'/);
  assert.match(SERIAL_FORM, /\|\| 'ubuntu-latest' }}$/);
  const setup = fs.readFileSync(path.join(root, 'tools/runner/setup.sh'), 'utf8');
  assert.match(setup, /^SERIAL_LABEL="zuz-serial"$/m);
  assert.match(setup, /^LABELS="zuz"$/m);
  const doc = fs.readFileSync(path.join(root, 'docs/setup/self-hosted-runner.md'), 'utf8');
  assert.ok(doc.includes('["self-hosted","linux","x64","zuz"]'), 'the doc gives the CI_RUNS_ON value');
  for (const key of Object.keys(EXCEPTIONS)) assert.ok(doc.includes(key), `the doc lists the exception ${key}`);
});
